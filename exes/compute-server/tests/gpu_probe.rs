//! Regression tests for Docker GPU probe interruption cleanup (#1310) and
//! Histology PyTorch CUDA probing under CDI (#1347).
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use compute_server::api::new_job_id;
use compute_server::config::{RunnerKind, ServeConfig};
use compute_server::detect::{self, DockerGpuProbe};
use compute_server::gpu::{old_driver, unsupported_gpu, Gpu, GpuState};
use compute_server::server::{self, Running};
use compute_server::tools;
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

const CODE: &str = "probe-test-code";

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn write_executable(path: &Path, content: &str) {
    std::fs::write(path, content).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn write_fake_torch(dir: &Path, init_py: &str) {
    let pkg = dir.join("torch");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(pkg.join("__init__.py"), init_py).unwrap();
}

fn prepended_path(bin_dir: &Path) -> String {
    let path = std::env::var("PATH").unwrap_or_default();
    format!("{}:{path}", bin_dir.display())
}

fn wait_nonempty_file(path: &Path, timeout: Duration) -> String {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {}",
            path.display()
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn wait_child_exit(child: &mut Child, timeout: Duration) -> std::process::ExitStatus {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        assert!(Instant::now() < deadline, "child did not exit in time");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Builds an isolated stand-in `docker` + `nvidia-smi` directory where `docker run`
/// records its `--name` into `state/started`, creates `state/live/<name>`, and hangs.
fn hanging_docker_env() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let state = root.path().join("state");
    std::fs::create_dir_all(state.join("live")).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(state.join("live/other-instance-container"), "alive").unwrap();

    let docker = r#"#!/bin/sh
state="$PROBE_STATE_DIR"
case "$1" in
  info)
    printf ' Runtimes: io.containerd.runc.v2 nvidia runc\n Name: elsewhere\n'
    exit 0
    ;;
  image)
    exit 0
    ;;
  container|ps)
    echo "broad-sweep:$*" >> "$state/errors"
    exit 1
    ;;
  rm)
    echo "$*" >> "$state/removed"
    if [ "$2" != "--force" ] || [ -z "$3" ]; then
      echo "bad-rm:$*" >> "$state/errors"
      exit 1
    fi
    if [ "$3" = "other-instance-container" ]; then
      echo "touched-other" >> "$state/errors"
      exit 1
    fi
    if [ ! -e "$state/tried" ]; then
      : > "$state/tried"
      echo 'daemon still creating container' >&2
      exit 1
    fi
    rm -f "$state/live/$3"
    exit 0
    ;;
  run)
    name= last=
    for word; do
      [ "$last" != --name ] || name=$word
      last=$word
    done
    [ -n "$name" ] || { echo "missing-name" >> "$state/errors"; exit 1; }
    : > "$state/live/$name"
    printf '%s\n' "$name" > "$state/started.tmp"
    mv "$state/started.tmp" "$state/started"
    exec sleep 60
    ;;
  *)
    exit 1
    ;;
esac
"#;
    write_executable(&bin.join("docker"), docker);
    write_executable(&bin.join("nvidia-smi"), "#!/bin/sh\necho 'Test GPU'\n");
    (root, bin, state)
}

#[test]
fn sigterm_during_hanging_startup_serve_gpu_probe_removes_exact_probe_container() {
    let (_root, bin, state) = hanging_docker_env();
    let data = tempfile::tempdir().unwrap();
    let mut guard = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([
                "serve",
                "--runner",
                "docker",
                "--image",
                "hang-probe",
                "--insecure-http",
                "--listen",
                "127.0.0.1:0",
                "--data-dir",
                data.path().to_str().unwrap(),
            ])
            .env("PATH", prepended_path(&bin))
            .env("PROBE_STATE_DIR", &state)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let probe_name = wait_nonempty_file(&state.join("started"), Duration::from_secs(15));
    assert!(
        probe_name.starts_with("neurodesk-compute-gpu-"),
        "{probe_name}"
    );

    let pid = rustix::process::Pid::from_raw(guard.0.id() as i32).unwrap();
    let sent = Instant::now();
    rustix::process::kill_process(pid, rustix::process::Signal::TERM).unwrap();
    let status = wait_child_exit(&mut guard.0, Duration::from_secs(15));
    assert!(!status.success(), "serve should exit non-zero on SIGTERM");
    assert!(
        sent.elapsed() < Duration::from_secs(10),
        "serve took too long to exit after SIGTERM: {:?}",
        sent.elapsed()
    );

    let removed = std::fs::read_to_string(state.join("removed")).unwrap_or_default();
    assert!(
        removed.contains(&format!("rm --force {probe_name}")),
        "exact probe container not removed:\n{removed}"
    );
    assert!(
        !state.join("live").join(&probe_name).exists(),
        "probe container still alive"
    );
    assert!(
        state.join("live/other-instance-container").exists(),
        "unrelated instance container was touched"
    );
    assert!(
        !state.join("errors").exists(),
        "unexpected docker calls: {}",
        std::fs::read_to_string(state.join("errors")).unwrap_or_default()
    );
}

#[test]
fn sigterm_during_hanging_doctor_gpu_probe_removes_exact_probe_container() {
    let (_root, bin, state) = hanging_docker_env();
    let data = tempfile::tempdir().unwrap();
    let mut guard = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([
                "doctor",
                "--runner",
                "docker",
                "--image",
                "hang-probe",
                "--data-dir",
                data.path().to_str().unwrap(),
            ])
            .env("PATH", prepended_path(&bin))
            .env("PROBE_STATE_DIR", &state)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap(),
    );

    let probe_name = wait_nonempty_file(&state.join("started"), Duration::from_secs(15));
    assert!(
        probe_name.starts_with("neurodesk-compute-gpu-"),
        "{probe_name}"
    );

    let pid = rustix::process::Pid::from_raw(guard.0.id() as i32).unwrap();
    let sent = Instant::now();
    rustix::process::kill_process(pid, rustix::process::Signal::TERM).unwrap();
    let status = wait_child_exit(&mut guard.0, Duration::from_secs(15));
    assert!(!status.success(), "doctor should exit non-zero on SIGTERM");
    assert!(
        sent.elapsed() < Duration::from_secs(10),
        "doctor took too long to exit after SIGTERM: {:?}",
        sent.elapsed()
    );

    let removed = std::fs::read_to_string(state.join("removed")).unwrap_or_default();
    assert!(
        removed.contains(&format!("rm --force {probe_name}")),
        "exact probe container not removed:\n{removed}"
    );
    assert!(!state.join("live").join(&probe_name).exists());
    assert!(state.join("live/other-instance-container").exists());
    assert!(!state.join("errors").exists());
}

/// Run only this test in a subprocess with its own PATH. Other tests may
/// be spawning commands at the same time.
fn probe_stand_ins() -> Option<PathBuf> {
    const ROOT: &str = "NEURODESK_TEST_GPU_STANDINS";
    if let Some(path) = std::env::var_os(ROOT) {
        return Some(path.into());
    }
    let dir = tempfile::tempdir().expect("temp dir");
    let root = dir.path().to_path_buf();
    let bin = root.join("bin");
    let py = root.join("py");
    std::fs::create_dir_all(&bin).unwrap();

    let fake_tensor = concat!(
        "class _Tensor:\n",
        "    def __init__(self, vals):\n",
        "        self._vals = list(vals)\n",
        "    def __add__(self, other):\n",
        "        return _Tensor([v + other for v in self._vals])\n",
        "    def sum(self):\n",
        "        return _Tensor([sum(self._vals)])\n",
        "    def item(self):\n",
        "        return self._vals[0]\n",
        "def ones(n, device=None):\n",
        "    assert device == 'cuda', f'expected cuda, got {device}'\n",
        "    return _Tensor([1.0] * n)\n",
    );
    write_fake_torch(
        &py.join("true"),
        &format!(
            concat!(
                "{fake_tensor}",
                "class _Version:\n",
                "    cuda = '12.9'\n",
                "version = _Version()\n",
                "class _Cuda:\n",
                "    def is_available(self):\n",
                "        return True\n",
                "    def get_device_name(self, idx):\n",
                "        return 'Container RTX 5090'\n",
                "    def init(self):\n",
                "        pass\n",
                "cuda = _Cuda()\n",
            ),
            fake_tensor = fake_tensor
        ),
    );
    write_fake_torch(
        &py.join("true-noname"),
        &format!(
            concat!(
                "{fake_tensor}",
                "class _Cuda:\n",
                "    def is_available(self):\n",
                "        return True\n",
                "    def get_device_name(self, idx):\n",
                "        raise RuntimeError('no name')\n",
                "cuda = _Cuda()\n",
            ),
            fake_tensor = fake_tensor
        ),
    );
    write_fake_torch(
        &py.join("no-kernel"),
        concat!(
            "class _Version:\n",
            "    cuda = '12.9'\n",
            "version = _Version()\n",
            "class _Cuda:\n",
            "    def is_available(self):\n",
            "        return True\n",
            "    def get_device_name(self, idx):\n",
            "        return 'Tesla V100-SXM2-32GB'\n",
            "cuda = _Cuda()\n",
            "def ones(n, device=None):\n",
            "    raise RuntimeError(\n",
            "        'CUDA error: no kernel image is available for execution on the device\\n'\n",
            "        \"Search for `cudaErrorNoKernelImageForDevice' in https://docs.nvidia.com/cuda/cuda-runtime-api/group__CUDART__TYPES.html for more information.\\n\"\n",
            "        'CUDA kernel errors might be asynchronously reported at some other API call, so the stacktrace below might be incorrect.\\n'\n",
            "        'For debugging consider passing CUDA_LAUNCH_BLOCKING=1\\n'\n",
            "        'Compile with `TORCH_USE_CUDA_DSA` to enable device-side assertions.'\n",
            "    )\n",
        ),
    );
    write_fake_torch(
        &py.join("no-kernel-noname"),
        concat!(
            "class _Cuda:\n",
            "    def is_available(self):\n",
            "        return True\n",
            "    def get_device_name(self, idx):\n",
            "        raise RuntimeError('no name')\n",
            "cuda = _Cuda()\n",
            "def ones(n, device=None):\n",
            "    raise RuntimeError(\n",
            "        'CUDA error: no kernel image is available for execution on the device\\n'\n",
            "        'For debugging consider passing CUDA_LAUNCH_BLOCKING=1'\n",
            "    )\n",
        ),
    );
    write_fake_torch(
        &py.join("cuda-oom"),
        concat!(
            "class OutOfMemoryError(RuntimeError):\n",
            "    pass\n",
            "class _Cuda:\n",
            "    def is_available(self):\n",
            "        return True\n",
            "    def get_device_name(self, idx):\n",
            "        return 'NVIDIA A100'\n",
            "cuda = _Cuda()\n",
            "def ones(n, device=None):\n",
            "    raise OutOfMemoryError('CUDA out of memory. Tried to allocate 2.00 MiB.')\n",
        ),
    );
    write_fake_torch(
                &py.join("false-old"),
                concat!(
                    "class _Version:\n",
                    "    cuda = '12.9'\n",
                    "version = _Version()\n",
                    "class _Cuda:\n",
                    "    def is_available(self):\n",
                    "        return False\n",
                    "    def init(self):\n",
                    "        raise RuntimeError(\n",
                    "            'The NVIDIA driver on your system is too old (found version 11080). '\n",
                    "            'Please update your GPU driver by downloading and installing a new version '\n",
                    "            'from the URL: http://www.nvidia.com/Download/index.aspx '\n",
                    "            'Alternatively, go to: https://pytorch.org'\n",
                    "        )\n",
                    "cuda = _Cuda()\n",
                ),
            );
    write_fake_torch(
        &py.join("false-plain"),
        concat!(
            "class _Cuda:\n",
            "    def is_available(self):\n",
            "        return False\n",
            "    def init(self):\n",
            "        pass\n",
            "cuda = _Cuda()\n",
        ),
    );
    write_fake_torch(
        &py.join("import-error"),
        "raise ImportError('libcuda.so.1: cannot open shared object file')\n",
    );

    // CDI-style stand-in: ignores NVIDIA_REQUIRE_CUDA so nvidia-smi always
    // succeeds, while /opt/histo2mri/venv/bin/python runs real python3 with
    // the requested fake torch module.
    let docker = format!(
        r#"#!/bin/sh
root="{root}"
case "$1" in
  info)
    printf ' Runtimes: io.containerd.runc.v2 nvidia runc\n Name: elsewhere\n'
    exit 0
    ;;
  image)
    exit 0
    ;;
  rm)
    echo "$3" >> "$root/removed"
    exit 0
    ;;
  run)
    ;;
  *)
    exit 1
    ;;
esac

gpus= smi= py= image= name= cuda= job= script=
last= next_script=
for word; do
  if [ "$next_script" = yes ]; then
    script=$word
    next_script=
    continue
  fi
  [ "$last" != --name ] || name=$word
  last=$word
  case "$word" in
    --gpus) gpus=yes ;;
    nvidia-smi) smi=yes ;;
    /opt/histo2mri/venv/bin/python) py=yes ;;
    -c) next_script=yes ;;
    NVIDIA_REQUIRE_CUDA=*) cuda=${{word#*=}} ;;
    *:/job) job=${{word%:/job}}; out=$job/out ;;
    inflight:*|cdi-works|torch-*|vnmd/*) image=$word ;;
  esac
done

[ -z "$job" ] || [ ! -d "$job" ] || printf '%s\n' "$@" > "$job/docker-args"

case "$image" in
  inflight:*)
    dir=${{image#inflight:}}
    if [ -e "$dir/hang" ]; then
      printf '%s\n' "$name" > "$dir/started.tmp"
      mv "$dir/started.tmp" "$dir/started"
      exec sleep 60
    fi
    echo 'docker: Error response from daemon: exec: "nvidia-smi": executable file not found in $PATH.' >&2
    exit 127
    ;;
esac

if [ -n "$py" ]; then
  [ "$gpus" = yes ] || {{ echo "missing --gpus" >&2; exit 2; }}
  mode=
  case "$image" in
    torch-*) mode=${{image#torch-}} ;;
    vnmd/histo2mri*)
      [ "$cuda" = 'cuda>=12.0' ] || {{ echo "missing NVIDIA_REQUIRE_CUDA=$cuda" >&2; exit 2; }}
      if [ -f "$root/histo-mode" ]; then
        mode=$(cat "$root/histo-mode")
      else
        mode=false-old
      fi
      ;;
  esac
  case "$mode" in
    true|true-noname|no-kernel|no-kernel-noname|cuda-oom|false-old|false-plain|import-error)
      PYTHONPATH="$root/py/$mode" exec python3 -c "$script"
      ;;
    silent)
      exit 0
      ;;
    garbage)
      echo 'True'
      exit 0
      ;;
    missing-py)
      echo 'docker: Error response from daemon: OCI runtime create failed: exec: "/opt/histo2mri/venv/bin/python": stat /opt/histo2mri/venv/bin/python: no such file or directory: unknown.' >&2
      exit 127
      ;;
    hang)
      exec sleep 60
      ;;
    *)
      echo "unknown mode: $mode" >&2
      exit 2
      ;;
  esac
fi

if [ -n "$smi" ]; then
  echo 'NVIDIA RTX A6000'
  exit 0
fi

case "$image" in
  vnmd/spinalcordtoolbox*)
    echo 'MEAN(area)' > "$out/morphometry.csv"
    ;;
  vnmd/histo2mri*)
    for file in preproc_T1w.nii.gz brain_mask.nii.gz preproc_T1w.json qc_00_mri_preproc.png; do
      echo x > "$out/$file"
    done
    ;;
  *)
    echo volume > "$out/volume.nii.gz"
    ;;
esac
"#,
        root = root.display()
    );
    write_executable(&bin.join("docker"), &docker);
    write_executable(&bin.join("nvidia-smi"), "#!/bin/sh\necho 'Test GPU'\n");

    let thread = std::thread::current();
    let name = thread.name().expect("named Rust test");
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env("PATH", prepended_path(&bin))
        .env(ROOT, &root)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    None
}

async fn start_paired_server(
    data_dir: &Path,
    configure: impl FnOnce(&mut ServeConfig),
) -> (Running, reqwest::Client, String) {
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
    let token = paired["token"].as_str().unwrap().to_owned();
    (running, client, token)
}

fn minimal_nifti() -> Vec<u8> {
    let mut nifti = vec![0u8; 352];
    nifti[0..4].copy_from_slice(&348i32.to_le_bytes());
    nifti[344..348].copy_from_slice(b"n+1\0");
    nifti
}

#[tokio::test]
async fn shutdown_during_inflight_settled_gpu_probe_removes_exact_probe_container() {
    let Some(standin_root) = probe_stand_ins() else {
        return;
    };
    let state = tempfile::tempdir().unwrap();
    let image = format!("inflight:{}", state.path().display());
    let data = tempfile::tempdir().unwrap();

    let (running, client, token) = start_paired_server(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = image.clone();
        config.gpu = Gpu::new(RunnerKind::Docker, image.clone(), Vec::new())
            .recheck_after(Duration::from_millis(50))
            .into();
    })
    .await;

    std::fs::write(state.path().join("hang"), "1").unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    let url = format!("{}/api/v1/jobs", running.base_url("http"));
    let submit_client = client.clone();
    let submit_token = token.clone();
    let submit_task = tokio::spawn(async move {
        let spec = json!({
            "tool": "nesvor",
            "command": "reconstruct",
            "stacks": [{ "file": "stack-0", "thickness": 3.0 }],
        });
        let form = Form::new().part("spec", Part::text(spec.to_string())).part(
            "stack-0",
            Part::bytes(minimal_nifti()).file_name("stack.nii"),
        );
        let _ = submit_client
            .post(url)
            .bearer_auth(submit_token)
            .header("Idempotency-Key", new_job_id())
            .multipart(form)
            .send()
            .await;
    });

    let started = state.path().join("started");
    let probe_name =
        tokio::task::spawn_blocking(move || wait_nonempty_file(&started, Duration::from_secs(10)))
            .await
            .unwrap();
    assert!(
        probe_name.starts_with("neurodesk-compute-gpu-"),
        "{probe_name}"
    );

    let shutdown_start = Instant::now();
    tokio::time::timeout(Duration::from_secs(10), running.shutdown())
        .await
        .expect("shutdown hung on in-flight GPU probe");
    assert!(
        shutdown_start.elapsed() < Duration::from_secs(8),
        "shutdown took {:?}",
        shutdown_start.elapsed()
    );
    let _ = tokio::time::timeout(Duration::from_secs(5), submit_task).await;

    let removed = std::fs::read_to_string(standin_root.join("removed")).unwrap_or_default();
    assert!(
        removed.lines().any(|line| line.trim() == probe_name),
        "in-flight probe container {probe_name} not removed:\n{removed}"
    );
}

#[tokio::test]
async fn cdi_old_driver_nvidia_smi_succeeds_but_histo2mri_torch_probe_falls_back_to_cpu() {
    let Some(standin_root) = probe_stand_ins() else {
        return;
    };
    std::fs::write(standin_root.join("histo-mode"), "false-old").unwrap();

    // 1. Live server: NeSVoR uses GPU, SCT needs no GPU, Histology falls back to CPU
    // with the old-driver diagnostic while keeping the device name.
    let histo = tools::find(&tools::registry(), "histo2mri").unwrap();
    let pinned = histo.pinned_image().unwrap();
    let data = tempfile::tempdir().unwrap();
    let (running, client, token) = start_paired_server(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = "cdi-works".into();
        config.gpu = Gpu::new(
            RunnerKind::Docker,
            "cdi-works".into(),
            vec![(pinned, histo.min_cuda())],
        )
        .into();
    })
    .await;

    let info: Value = client
        .get(format!("{}/api/v1/info", running.base_url("http")))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tool_gpu = |id: &str| {
        info["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["id"] == id)
            .unwrap()["gpu"]
            .clone()
    };
    assert_eq!(
        tool_gpu("nesvor"),
        json!({ "available": true, "name": "NVIDIA RTX A6000" })
    );
    assert_eq!(tool_gpu("sct"), Value::Null);
    assert_eq!(
        tool_gpu("histo2mri"),
        json!({ "available": false, "name": "Test GPU" })
    );

    let run_job = |spec: Value, part: &'static str| {
        let client = client.clone();
        let token = token.clone();
        let base = running.base_url("http");
        async move {
            let form = Form::new()
                .part("spec", Part::text(spec.to_string()))
                .part(part, Part::bytes(minimal_nifti()).file_name("in.nii"));
            let resp = client
                .post(format!("{base}/api/v1/jobs"))
                .bearer_auth(&token)
                .header("Idempotency-Key", new_job_id())
                .multipart(form)
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::ACCEPTED);
            let accepted: Value = resp.json().await.unwrap();
            let id = accepted["id"].as_str().unwrap().to_owned();
            for _ in 0..300 {
                let job: Value = client
                    .get(format!("{base}/api/v1/jobs/{id}"))
                    .bearer_auth(&token)
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                if !job["finishedAt"].is_null() {
                    return job;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("job {id} did not finish");
        }
    };

    let histo_job = run_job(
        json!({ "tool": "histo2mri", "command": "preprocess-mri", "options": {} }),
        "mri",
    )
    .await;
    assert_eq!(histo_job["status"], "succeeded", "{histo_job}");
    let histo_args = std::fs::read_to_string(
        data.path()
            .join("jobs")
            .join(histo_job["id"].as_str().unwrap())
            .join("docker-args"),
    )
    .unwrap();
    assert!(
        !histo_args.contains("--gpus"),
        "histo2mri should run without --gpus:\n{histo_args}"
    );
    let histo_log = client
        .get(format!(
            "{}/api/v1/jobs/{}/outputs/log.txt",
            running.base_url("http"),
            histo_job["id"].as_str().unwrap()
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        histo_log.contains("The NVIDIA driver is too old")
            && histo_log.contains("11080")
            && histo_log.contains("running on the CPU"),
        "{histo_log}"
    );

    let nesvor_job = run_job(
        json!({
            "tool": "nesvor",
            "command": "reconstruct",
            "stacks": [{ "file": "stack-0", "thickness": 3.0 }],
        }),
        "stack-0",
    )
    .await;
    assert_eq!(nesvor_job["status"], "succeeded", "{nesvor_job}");
    let nesvor_args = std::fs::read_to_string(
        data.path()
            .join("jobs")
            .join(nesvor_job["id"].as_str().unwrap())
            .join("docker-args"),
    )
    .unwrap();
    assert!(
        nesvor_args.contains("--gpus"),
        "nesvor should still get --gpus:\n{nesvor_args}"
    );
    running.shutdown().await;

    // 2. `doctor` CLI output under the exact same CDI old-driver stand-in.
    let doc_data = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
        .args([
            "doctor",
            "--runner",
            "docker",
            "--image",
            "cdi-works",
            "--data-dir",
            doc_data.path().to_str().unwrap(),
        ])
        .env("PATH", prepended_path(&standin_root.join("bin")))
        .output()
        .unwrap();
    let text = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
    assert_eq!(output.status.code(), Some(0), "{text}");
    assert!(
        text.contains("[ok] NeSVoR (nesvor): ready; runs on NVIDIA RTX A6000"),
        "{text}"
    );
    assert!(
        text.contains("[ok] Spinal Cord Toolbox (sct): ready; runs on the CPU, needs no GPU"),
        "{text}"
    );
    assert!(
        text.contains(
            "[ok] Histology to MRI (histo2mri): ready; runs on the CPU, because the NVIDIA driver is too old"
        ),
        "{text}"
    );
    assert!(text.contains("11080"), "{text}");
}

#[tokio::test]
async fn histo2mri_torch_probe_covers_true_false_unknown_and_transient_recovery() {
    let Some(standin_root) = probe_stand_ins() else {
        return;
    };
    let probe = DockerGpuProbe::TorchCuda {
        python: compute_server::tools::histo2mri::PYTHON,
    };
    let check = |image: &'static str, limit: Duration| {
        let name = format!("neurodesk-compute-gpu-test-{}", new_job_id());
        async move {
            let info = detect::gpu_for_probe(
                RunnerKind::Docker,
                image,
                Some("12.0"),
                limit,
                &name,
                probe,
                &CancellationToken::new(),
            )
            .await;
            (info, name)
        }
    };

    // Affirmative True with container device name.
    let (works, _) = check("torch-true", Duration::from_secs(15)).await;
    assert_eq!(works.state, GpuState::Works);
    assert_eq!(works.name.as_deref(), Some("Container RTX 5090"));

    // Affirmative True without container device name falls back to host name.
    let (works_host, _) = check("torch-true-noname", Duration::from_secs(15)).await;
    assert_eq!(works_host.state, GpuState::Works);
    assert_eq!(works_host.name.as_deref(), Some("Test GPU"));

    // Pre-Turing GPU (V100): is_available() is True, kernel fails with no kernel image -> Refused.
    let (no_kernel, _) = check("torch-no-kernel", Duration::from_secs(15)).await;
    let GpuState::Refused(ref nk_err) = no_kernel.state else {
        panic!("expected Refused, got {no_kernel:?}");
    };
    assert!(!old_driver(nk_err), "{nk_err}");
    assert!(unsupported_gpu(nk_err), "{nk_err}");
    assert_eq!(
        nk_err,
        "this GPU (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image \
         (CUDA error: no kernel image is available for execution on the device)"
    );
    assert!(!no_kernel.offered(), "{no_kernel:?}");
    assert_eq!(no_kernel.name.as_deref(), Some("Tesla V100-SXM2-32GB"));

    // Unnamed unsupported GPU must not borrow the host's first GPU name.
    let (no_kernel_noname, _) = check("torch-no-kernel-noname", Duration::from_secs(15)).await;
    let GpuState::Refused(ref nkn_err) = no_kernel_noname.state else {
        panic!("expected Refused, got {no_kernel_noname:?}");
    };
    assert_eq!(
        nkn_err,
        "this GPU is too old for the PyTorch in the image \
         (CUDA error: no kernel image is available for execution on the device)"
    );
    assert!(!no_kernel_noname.offered(), "{no_kernel_noname:?}");
    assert_eq!(no_kernel_noname.name, None);

    // Other CUDA runtime error (e.g. OOM from another process) -> Unknown, not Refused.
    let (oom, _) = check("torch-cuda-oom", Duration::from_secs(15)).await;
    let GpuState::Unknown(ref oom_err) = oom.state else {
        panic!("expected Unknown, got {oom:?}");
    };
    assert!(oom_err.contains("CUDA out of memory"), "{oom_err}");
    assert!(oom.offered(), "{oom:?}");
    assert_eq!(oom.name.as_deref(), Some("Test GPU"));

    // Confirmed False on old driver -> Refused (old_driver), host name kept.
    let (old, _) = check("torch-false-old", Duration::from_secs(15)).await;
    let GpuState::Refused(ref old_err) = old.state else {
        panic!("expected Refused, got {old:?}");
    };
    assert!(old_driver(old_err), "{old_err}");
    assert_eq!(old.name.as_deref(), Some("Test GPU"));

    // Confirmed False without driver-too-old error -> Refused (generic PyTorch CPU fallback).
    let (plain_false, _) = check("torch-false-plain", Duration::from_secs(15)).await;
    let GpuState::Refused(ref plain_err) = plain_false.state else {
        panic!("expected Refused, got {plain_false:?}");
    };
    assert!(!old_driver(plain_err), "{plain_err}");
    assert_eq!(plain_false.name.as_deref(), Some("Test GPU"));
    assert!(
        plain_false
            .problem()
            .unwrap()
            .reason
            .contains("PyTorch cannot use the GPU"),
        "{plain_false:?}"
    );

    // Non-affirmative exit 0 and unknown errors -> Unknown (offered, not cached indefinitely).
    for image in [
        "torch-silent",
        "torch-garbage",
        "torch-missing-py",
        "torch-import-error",
    ] {
        let (unknown, _) = check(image, Duration::from_secs(15)).await;
        assert!(
            matches!(unknown.state, GpuState::Unknown(_)),
            "{image}: {unknown:?}"
        );
        assert!(unknown.offered(), "{image}: {unknown:?}");
        assert_eq!(unknown.name.as_deref(), Some("Test GPU"), "{image}");
    }

    // Hanging torch probe times out boundedly and removes its exact probe container.
    let (timed_out, hang_name) = check("torch-hang", Duration::from_secs(1)).await;
    assert!(
        matches!(timed_out.state, GpuState::Unknown(ref msg) if msg.contains("timed out")),
        "{timed_out:?}"
    );
    let removed = std::fs::read_to_string(standin_root.join("removed")).unwrap_or_default();
    assert!(
        removed.lines().any(|line| line.trim() == hang_name),
        "timed-out torch probe container {hang_name} not removed:\n{removed}"
    );

    // Transient failure on pinned Histology image is NOT cached indefinitely.
    std::fs::write(standin_root.join("histo-mode"), "import-error").unwrap();
    let histo = tools::find(&tools::registry(), "histo2mri").unwrap();
    let pinned = histo.pinned_image().unwrap();
    let gpu = Gpu::new(
        RunnerKind::Docker,
        "cdi-works".into(),
        vec![(pinned, histo.min_cuda())],
    )
    .recheck_after(Duration::from_millis(50));

    let first = gpu.settled(Some(pinned)).await;
    assert!(matches!(first.state, GpuState::Unknown(_)), "{first:?}");

    std::fs::write(standin_root.join("histo-mode"), "true").unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let recovered = gpu.settled(Some(pinned)).await;
    assert_eq!(recovered.state, GpuState::Works);
    assert_eq!(recovered.name.as_deref(), Some("Container RTX 5090"));
}

#[test]
fn cpu_flag_skips_all_gpu_probes_including_histo2mri() {
    let root = tempfile::tempdir().unwrap();
    let bin = root.path().join("bin");
    let calls = root.path().join("docker-calls");
    std::fs::create_dir_all(&bin).unwrap();
    let docker = format!(
        r#"#!/bin/sh
echo "$*" >> "{calls}"
case "$1" in
  info) printf ' Runtimes: nvidia runc\n Name: elsewhere\n'; exit 0 ;;
  image) exit 0 ;;
  run) echo "unexpected docker run under --cpu" >&2; exit 1 ;;
  *) exit 0 ;;
esac
"#,
        calls = calls.display()
    );
    write_executable(&bin.join("docker"), &docker);
    write_executable(&bin.join("nvidia-smi"), "#!/bin/sh\necho 'Test GPU'\n");

    let data = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
        .args([
            "doctor",
            "--runner",
            "docker",
            "--cpu",
            "--image",
            "cdi-works",
            "--data-dir",
            data.path().to_str().unwrap(),
        ])
        .env("PATH", prepended_path(&bin))
        .output()
        .unwrap();
    let text = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
    assert_eq!(output.status.code(), Some(0), "{text}");
    assert!(text.contains("--cpu"), "{text}");
    let logged = std::fs::read_to_string(&calls).unwrap_or_default();
    assert!(
        !logged.lines().any(|line| line.starts_with("run ")),
        "expected no docker run probes under --cpu:\n{logged}"
    );
}

#[tokio::test]
async fn pre_turing_gpu_no_kernel_image_falls_back_to_cpu_without_gpus() {
    let Some(standin_root) = probe_stand_ins() else {
        return;
    };
    std::fs::write(standin_root.join("histo-mode"), "no-kernel").unwrap();

    let histo = tools::find(&tools::registry(), "histo2mri").unwrap();
    let pinned = histo.pinned_image().unwrap();
    let data = tempfile::tempdir().unwrap();
    let (running, client, token) = start_paired_server(data.path(), |config| {
        config.runner = RunnerKind::Docker;
        config.image = "cdi-works".into();
        config.gpu = Gpu::new(
            RunnerKind::Docker,
            "cdi-works".into(),
            vec![(pinned, histo.min_cuda())],
        )
        .into();
    })
    .await;

    let info: Value = client
        .get(format!("{}/api/v1/info", running.base_url("http")))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let histo_gpu = info["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["id"] == "histo2mri")
        .unwrap()["gpu"]
        .clone();
    assert_eq!(
        histo_gpu,
        json!({ "available": false, "name": "Tesla V100-SXM2-32GB" })
    );

    let spec = json!({ "tool": "histo2mri", "command": "preprocess-mri", "options": {} });
    let form = Form::new()
        .part("spec", Part::text(spec.to_string()))
        .part("mri", Part::bytes(minimal_nifti()).file_name("in.nii"));
    let resp = client
        .post(format!("{}/api/v1/jobs", running.base_url("http")))
        .bearer_auth(&token)
        .header("Idempotency-Key", new_job_id())
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::ACCEPTED);
    let accepted: Value = resp.json().await.unwrap();
    let id = accepted["id"].as_str().unwrap().to_owned();
    let mut finished = None;
    for _ in 0..300 {
        let job: Value = client
            .get(format!("{}/api/v1/jobs/{id}", running.base_url("http")))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if !job["finishedAt"].is_null() {
            finished = Some(job);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let job = finished.expect("job did not finish");
    assert_eq!(job["status"], "succeeded", "{job}");

    let docker_args =
        std::fs::read_to_string(data.path().join("jobs").join(&id).join("docker-args")).unwrap();
    assert!(
        !docker_args.contains("--gpus"),
        "histo2mri should run without --gpus on pre-Turing GPU:\n{docker_args}"
    );

    let log = client
        .get(format!(
            "{}/api/v1/jobs/{id}/outputs/log.txt",
            running.base_url("http")
        ))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        log.contains("Tesla V100-SXM2-32GB")
            && log.contains("too old for the PyTorch in the image")
            && log.contains("running on the CPU"),
        "{log}"
    );
    running.shutdown().await;

    let doc_data = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
        .args([
            "doctor",
            "--runner",
            "docker",
            "--image",
            "cdi-works",
            "--data-dir",
            doc_data.path().to_str().unwrap(),
        ])
        .env("PATH", prepended_path(&standin_root.join("bin")))
        .output()
        .unwrap();
    let text = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
    assert_eq!(output.status.code(), Some(0), "{text}");
    assert!(
        text.contains(
            "[ok] Histology to MRI (histo2mri): ready; runs on the CPU, because this GPU \
             (Tesla V100-SXM2-32GB) is too old for the PyTorch in the image"
        ),
        "{text}"
    );
}
