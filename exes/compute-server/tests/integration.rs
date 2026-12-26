//! End-to-end tests against an in-process server with the simulate runner.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use compute_server::config::{ServeConfig, TlsMode};
use compute_server::server::{self, Running};
use compute_server::tls;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt;
use reqwest::multipart::{Form, Part};
use reqwest::StatusCode;
use serde_json::{json, Value};

const TOKEN: &str = "test-token";

struct TestServer {
    running: Running,
    token: String,
    _data_dir: tempfile::TempDir,
    client: reqwest::Client,
}

impl TestServer {
    async fn start_with(configure: impl FnOnce(&mut ServeConfig)) -> TestServer {
        let data_dir = tempfile::tempdir().expect("temp dir");
        let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
        configure(&mut config);
        let running = server::start(config).await.expect("server starts");
        let client = reqwest::Client::new();
        let paired: Value = client
            .post(format!("{}/api/v1/pair", running.base_url("http")))
            .json(&json!({"code": TOKEN}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        TestServer {
            token: paired["token"].as_str().unwrap().to_owned(),
            running,
            _data_dir: data_dir,
            client: reqwest::Client::new(),
        }
    }

    async fn start() -> TestServer {
        TestServer::start_with(|_| {}).await
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.running.base_url("http"), path)
    }

    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.client.get(self.url(path)).bearer_auth(&self.token)
    }

    async fn post_job(&self, spec: &Value, files: &[(&str, Vec<u8>)]) -> reqwest::Response {
        self.post_key(spec, files, &compute_server::api::new_job_id())
            .await
    }

    async fn post_key(
        &self,
        spec: &Value,
        files: &[(&str, Vec<u8>)],
        key: &str,
    ) -> reqwest::Response {
        let mut form = Form::new().part(
            "spec",
            Part::text(spec.to_string())
                .mime_str("application/json")
                .unwrap(),
        );
        for (name, bytes) in files {
            form = form.part(
                name.to_string(),
                Part::bytes(bytes.clone()).file_name("upload.bin"),
            );
        }
        self.client
            .post(self.url("/api/v1/jobs"))
            .bearer_auth(&self.token)
            .header("Idempotency-Key", key)
            .multipart(form)
            .send()
            .await
            .expect("post")
    }

    async fn stop(self) {
        self.running.shutdown().await;
    }
}

/// A 4x4x4 float32 little-endian NIfTI-1 volume filled with `value`, gzipped.
fn nifti_gz(value: f32) -> Vec<u8> {
    let plain = nifti_plain(value);
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&plain).unwrap();
    encoder.finish().unwrap()
}

fn nifti_plain(value: f32) -> Vec<u8> {
    let mut bytes = vec![0u8; 352];
    bytes[0..4].copy_from_slice(&348i32.to_le_bytes());
    let dim: [i16; 8] = [3, 4, 4, 4, 1, 1, 1, 1];
    for (index, entry) in dim.iter().enumerate() {
        bytes[40 + index * 2..42 + index * 2].copy_from_slice(&entry.to_le_bytes());
    }
    bytes[70..72].copy_from_slice(&16i16.to_le_bytes());
    bytes[72..74].copy_from_slice(&32i16.to_le_bytes());
    for index in 0..4usize {
        bytes[76 + index * 4..80 + index * 4].copy_from_slice(&1f32.to_le_bytes());
    }
    bytes[108..112].copy_from_slice(&352f32.to_le_bytes());
    bytes[344..348].copy_from_slice(b"n+1\0");
    for _ in 0..64 {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn spec(stacks: usize, iterations: u64) -> Value {
    let stacks: Vec<Value> = (0..stacks)
        .map(|index| json!({ "file": format!("stack-{index}"), "thickness": 3.0 }))
        .collect();
    json!({
        "tool": "nesvor",
        "command": "reconstruct",
        "stacks": stacks,
        "options": { "iterations": iterations, "segmentation": true, "biasFieldCorrection": true }
    })
}

#[derive(Debug, Clone)]
struct SseEvent {
    name: String,
    data: Value,
}

/// Reads the whole SSE stream until `done` (or the connection closes) and
/// returns the parsed events.
async fn read_events(response: reqwest::Response) -> Vec<SseEvent> {
    let mut events = Vec::new();
    let mut buffer = String::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.expect("chunk");
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(end) = buffer.find("\n\n") {
            let block = buffer[..end].to_string();
            buffer.drain(..end + 2);
            let mut name = String::new();
            let mut data = String::new();
            for line in block.lines() {
                if let Some(value) = line.strip_prefix("event:") {
                    name = value.trim().to_string();
                } else if let Some(value) = line.strip_prefix("data:") {
                    data.push_str(value.trim_start());
                }
            }
            if name.is_empty() {
                continue;
            }
            let data: Value = serde_json::from_str(&data).unwrap_or(Value::Null);
            let is_done = name == "done";
            events.push(SseEvent { name, data });
            if is_done {
                return events;
            }
        }
    }
    events
}

async fn wait_for_status(server: &TestServer, id: &str, wanted: &str) -> Value {
    for _ in 0..200 {
        let job: Value = server
            .get(&format!("/api/v1/jobs/{id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if job["status"] == wanted {
            return job;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("job {id} never reached {wanted}");
}

#[tokio::test]
async fn info_and_auth() {
    let server = TestServer::start().await;

    let anonymous: Value = server
        .client
        .get(server.url("/api/v1/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anonymous["service"], "neurodesk-compute");
    assert_eq!(anonymous["protocol"], 1);
    assert_eq!(anonymous["auth"], "pairing");
    assert!(anonymous.get("tools").is_none());
    assert!(anonymous.get("cpu").is_none());

    let response = server.get("/api/v1/info").send().await.unwrap();
    assert_eq!(response.headers()["cache-control"], "no-store");
    let info: Value = response.json().await.unwrap();
    assert_eq!(info["simulated"], true);
    assert_eq!(info["runner"], "simulate");
    assert_eq!(info["cpu"], false);
    assert_eq!(info["tools"][0]["id"], "nesvor");
    assert_eq!(info["tools"][0]["commands"][0], "reconstruct");
    assert_eq!(info["limits"]["maxFiles"], 40);
    assert_eq!(info["gpu"]["available"], false);

    let probe: Value = server
        .client
        .get(server.url("/api/v1/info"))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(probe.get("tools").is_none());

    let response = server
        .client
        .get(server.url("/api/v1/jobs/none"))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(response.headers()["vary"], "Origin");
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");
    assert!(body["error"]["message"].is_string());

    let response = server
        .client
        .get(server.url("/api/v1/jobs/none"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = server.get("/api/v1/jobs/none").send().await.unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "not-found");

    server.stop().await;
}

#[tokio::test]
async fn info_reports_cpu_mode_only_when_authenticated() {
    let server = TestServer::start_with(|config| config.cpu = true).await;

    let anonymous: Value = server
        .client
        .get(server.url("/api/v1/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(anonymous.get("cpu").is_none());

    let info: Value = server
        .get("/api/v1/info")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["cpu"], true);
    assert_eq!(info["gpu"]["available"], false);

    server.stop().await;
}

#[tokio::test]
async fn cors_preflight() {
    let server = TestServer::start().await;

    let response = server
        .client
        .request(reqwest::Method::OPTIONS, server.url("/api/v1/jobs"))
        .header("Origin", "https://webapps.neurodesk.org")
        .header("Access-Control-Request-Method", "POST")
        .header("Access-Control-Request-Private-Network", "true")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let headers = response.headers();
    assert_eq!(
        headers["access-control-allow-origin"],
        "https://webapps.neurodesk.org"
    );
    assert_eq!(
        headers["access-control-allow-headers"],
        "Authorization, Content-Type, Idempotency-Key"
    );
    assert_eq!(
        headers["access-control-allow-methods"],
        "GET, POST, DELETE, OPTIONS"
    );
    assert_eq!(headers["access-control-allow-private-network"], "true");
    assert_eq!(headers["access-control-max-age"], "600");
    assert_eq!(headers["vary"], "Origin");

    let response = server
        .client
        .request(reqwest::Method::OPTIONS, server.url("/api/v1/jobs"))
        .header("Origin", "https://evil.example")
        .header("Access-Control-Request-Method", "POST")
        .send()
        .await
        .unwrap();
    assert!(response
        .headers()
        .get("access-control-allow-origin")
        .is_none());
    assert!(response
        .headers()
        .get("access-control-allow-private-network")
        .is_none());

    let response = server
        .get("/api/v1/info")
        .header("Origin", "http://localhost:5173")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.headers()["access-control-allow-origin"],
        "http://localhost:5173"
    );

    let response = server
        .get("/api/v1/info")
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert!(response
        .headers()
        .get("access-control-allow-origin")
        .is_none());

    server.stop().await;
}

/// Browsers speak HTTP/2 over TLS, where `:authority` replaces `Host`.
#[tokio::test]
async fn own_origin_is_admitted_over_tls_with_both_http_versions() {
    for strict in [false, true] {
        let data_dir = tempfile::tempdir().unwrap();
        let name = "compute.example";
        let files = tls::load_or_create_self_signed(data_dir.path(), &[name.into()], &[]).unwrap();
        let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
        config.strict_origins = strict;
        config.tls = TlsMode::Site {
            cert: files.cert,
            key: files.key,
        };
        let running = server::start(config).await.unwrap();
        let own = format!("https://{name}:{}", running.addr.port());
        let builder = || {
            reqwest::Client::builder()
                .danger_accept_invalid_certs(true)
                .resolve(name, running.addr)
        };
        for (client, version) in [
            (builder().http1_only(), reqwest::Version::HTTP_11),
            (builder(), reqwest::Version::HTTP_2),
        ] {
            let client = client.build().unwrap();
            let info = |origin: String| {
                client
                    .get(format!("{own}/api/v1/info"))
                    .header("Origin", origin)
                    .send()
            };
            let response = info(own.clone()).await.unwrap();
            assert_eq!(response.version(), version);
            assert_eq!(response.status(), StatusCode::OK, "{version:?}");
            assert_eq!(response.headers()["access-control-allow-origin"], own);
            for foreign in [
                "https://evil.example".to_string(),
                format!("https://{name}"),
                own.replace("https", "http"),
            ] {
                let response = info(foreign.clone()).await.unwrap();
                assert_eq!(
                    response.status(),
                    StatusCode::FORBIDDEN,
                    "{foreign} {version:?} strict={strict}"
                );
            }
        }
        // HTTP/2 carries `:authority`, which a `Host` header must not contradict.
        let client = builder().build().unwrap();
        for (host, status) in [
            (name.to_uppercase(), StatusCode::BAD_REQUEST),
            (
                format!("evil.example:{}", running.addr.port()),
                StatusCode::BAD_REQUEST,
            ),
            (own.replace("https://", "").to_uppercase(), StatusCode::OK),
        ] {
            let response = client
                .get(format!("{own}/api/v1/info"))
                .version(reqwest::Version::HTTP_2)
                .header("Host", &host)
                .send()
                .await
                .unwrap();
            assert_eq!(response.version(), reqwest::Version::HTTP_2);
            assert_eq!(response.status(), status, "{host}");
        }
        running.shutdown().await;
    }
}

#[tokio::test]
async fn full_job_lifecycle() {
    let server = TestServer::start().await;

    let response = server
        .post_job(
            &spec(2, 3000),
            &[("stack-0", nifti_gz(1.0)), ("stack-1", nifti_gz(3.0))],
        )
        .await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let accepted: Value = response.json().await.unwrap();
    let id = accepted["id"].as_str().unwrap().to_string();
    assert_eq!(id.len(), 32);
    assert_eq!(accepted["status"], "queued");
    assert_eq!(accepted["position"], 0);

    let response = server
        .client
        .get(server.url(&format!("/api/v1/jobs/{id}/events")))
        .bearer_auth(&server.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    let events = read_events(response).await;
    assert_eq!(
        events.first().map(|event| event.name.as_str()),
        Some("status")
    );
    assert_eq!(events.last().map(|event| event.name.as_str()), Some("done"));
    let first_progress = events
        .iter()
        .position(|event| event.name == "progress")
        .expect("progress");
    let first_log = events
        .iter()
        .position(|event| event.name == "log")
        .expect("log");
    let done_index = events.len() - 1;
    assert!(first_progress < done_index);
    assert!(first_log < done_index);
    let stages: Vec<String> = events
        .iter()
        .filter(|event| event.name == "progress")
        .map(|event| event.data["stage"].as_str().unwrap().to_string())
        .collect();
    assert!(stages.contains(&"Loading stacks".to_string()), "{stages:?}");
    assert!(stages.contains(&"Reconstruction".to_string()), "{stages:?}");
    assert!(stages.contains(&"Finished".to_string()), "{stages:?}");
    let fractions: Vec<f64> = events
        .iter()
        .filter(|event| event.name == "progress")
        .map(|event| event.data["fraction"].as_f64().unwrap())
        .collect();
    assert!(
        fractions
            .iter()
            .any(|fraction| *fraction > 0.4 && *fraction < 0.9),
        "{fractions:?}"
    );
    let log_levels: Vec<&str> = events
        .iter()
        .filter(|event| event.name == "log")
        .map(|event| event.data["level"].as_str().unwrap())
        .collect();
    assert!(log_levels
        .iter()
        .all(|level| ["info", "warning", "error"].contains(level)));
    let done = &events[done_index].data;
    assert_eq!(done["status"], "succeeded");
    assert_eq!(done["simulated"], true);
    assert_eq!(done["progress"], 1.0);
    assert!(done["startedAt"].is_string());
    assert!(done["finishedAt"].is_string());
    assert!(done["error"].is_null());
    let names: Vec<&str> = done["outputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|output| output["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["volume.nii.gz", "log.txt"]);

    let job: Value = server
        .get(&format!("/api/v1/jobs/{id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(job["status"], "succeeded");
    assert_eq!(job["tool"], "nesvor");
    assert_eq!(job["command"], "reconstruct");
    assert_eq!(job["outputs"][1]["contentType"], "text/plain");
    assert!(job["createdAt"].as_str().unwrap().ends_with('Z'));

    let response = server
        .get(&format!("/api/v1/jobs/{id}/outputs/volume.nii.gz"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "application/gzip");
    assert_eq!(
        response.headers()["content-disposition"],
        "attachment; filename=\"volume.nii.gz\""
    );
    let length: u64 = response.headers()["content-length"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let bytes = response.bytes().await.unwrap();
    assert_eq!(bytes.len() as u64, length);
    let mut decoded = Vec::new();
    GzDecoder::new(&bytes[..])
        .read_to_end(&mut decoded)
        .unwrap();
    assert_eq!(&decoded[344..348], b"n+1\0");
    assert_eq!(i16::from_le_bytes([decoded[70], decoded[71]]), 16);
    assert_eq!(decoded.len(), 352 + 64 * 4);
    for voxel in decoded[352..].as_chunks::<4>().0 {
        assert_eq!(f32::from_le_bytes(*voxel), 2.0);
    }

    let log = server
        .get(&format!("/api/v1/jobs/{id}/outputs/log.txt"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(log.contains(
        "argv: nesvor reconstruct --input-stacks /job/in/stack-0.nii.gz /job/in/stack-1.nii.gz"
    ));
    assert!(log.contains("NeSVoR training starts."));

    let response = server
        .get(&format!("/api/v1/jobs/{id}/outputs/../../token"))
        .send()
        .await
        .unwrap();
    assert_ne!(response.status(), StatusCode::OK);

    let response = server
        .client
        .delete(server.url(&format!("/api/v1/jobs/{id}")))
        .bearer_auth(&server.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = server
        .get(&format!("/api/v1/jobs/{id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = server
        .client
        .delete(server.url(&format!("/api/v1/jobs/{id}")))
        .bearer_auth(&server.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    server.stop().await;
}

#[tokio::test]
async fn cancel_running_job() {
    let server = TestServer::start().await;

    let response = server
        .post_job(&spec(1, 20000), &[("stack-0", nifti_gz(5.0))])
        .await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let accepted: Value = response.json().await.unwrap();
    let id = accepted["id"].as_str().unwrap().to_string();

    wait_for_status(&server, &id, "running").await;
    let stream = server
        .get(&format!("/api/v1/jobs/{id}/events"))
        .send()
        .await
        .unwrap();
    let reader = tokio::spawn(read_events(stream));

    tokio::time::sleep(Duration::from_millis(120)).await;
    let response = server
        .client
        .post(server.url(&format!("/api/v1/jobs/{id}/cancel")))
        .bearer_auth(&server.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    let events = tokio::time::timeout(Duration::from_secs(10), reader)
        .await
        .expect("stream closes")
        .unwrap();
    let done = events.last().expect("done event");
    assert_eq!(done.name, "done");
    assert_eq!(done.data["status"], "cancelled");
    assert!(events
        .iter()
        .any(|event| event.name == "status" && event.data["status"] == "cancelled"));
    let response = server
        .get(&format!("/api/v1/jobs/{id}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    server.stop().await;
}

#[tokio::test]
async fn queue_positions() {
    let server = TestServer::start().await;
    let mut ids = Vec::new();
    for _ in 0..3 {
        let response = server
            .post_job(&spec(1, 5000), &[("stack-0", nifti_gz(1.0))])
            .await;
        assert_eq!(response.status(), StatusCode::ACCEPTED);
        let accepted: Value = response.json().await.unwrap();
        ids.push(accepted["id"].as_str().unwrap().to_string());
    }
    let third: Value = server
        .get(&format!("/api/v1/jobs/{}", ids[2]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(third["status"], "queued");
    assert!(third["position"].as_u64().unwrap() >= 1);
    assert!(third["progress"].is_null());
    for id in &ids {
        let job = wait_for_status(&server, id, "succeeded").await;
        assert_eq!(job["position"], 0);
    }
    server.stop().await;
}

#[tokio::test]
async fn invalid_specs() {
    let server = TestServer::start().await;

    let mut bad = spec(1, 3000);
    bad["options"]["nIter"] = json!(5);
    let response = server.post_job(&bad, &[("stack-0", nifti_gz(1.0))]).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid-spec");
    assert!(body["error"]["message"].as_str().unwrap().contains("nIter"));

    let response = server
        .post_job(&spec(2, 3000), &[("stack-0", nifti_gz(1.0))])
        .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let response = server
        .post_job(&spec(1, 3000), &[("stack-0", b"not a nifti".to_vec())])
        .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body: Value = response.json().await.unwrap();
    assert!(body["error"]["message"].as_str().unwrap().contains("NIfTI"));

    let response = server
        .post_job(&spec(1, 3000), &[("stack-0", nifti_plain(1.0))])
        .await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    let accepted: Value = response.json().await.unwrap();
    wait_for_status(&server, accepted["id"].as_str().unwrap(), "succeeded").await;

    let response = server
        .client
        .post(server.url("/api/v1/jobs"))
        .bearer_auth(&server.token)
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    let form = Form::new().part("stack-0", Part::bytes(nifti_gz(1.0)));
    let response = server
        .client
        .post(server.url("/api/v1/jobs"))
        .bearer_auth(&server.token)
        .multipart(form)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);

    assert!(
        std::fs::read_dir(server._data_dir.path().join("jobs"))
            .unwrap()
            .count()
            <= 1
    );
    server.stop().await;
}

#[tokio::test]
async fn upload_limits() {
    let server = TestServer::start_with(|config| {
        config.max_upload_bytes = 2048;
        config.max_files = 2;
    })
    .await;

    let big = vec![0u8; 4096];
    let response = server.post_job(&spec(1, 3000), &[("stack-0", big)]).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "too-large");

    let response = server
        .post_job(
            &spec(3, 3000),
            &[
                ("stack-0", nifti_plain(1.0)[..100].to_vec()),
                ("stack-1", nifti_plain(1.0)[..100].to_vec()),
                ("stack-2", nifti_plain(1.0)[..100].to_vec()),
            ],
        )
        .await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

    server.stop().await;
}

/// Opens a job upload by hand: a head that announces `length` bytes, then the spec
/// and the start of a file. Returns the connection and the bytes still to send.
fn open_upload(
    server: &TestServer,
    host: &str,
    token: &str,
    tool: &str,
    length: usize,
) -> (TcpStream, usize) {
    let start = format!(
        "--x\r\nContent-Disposition: form-data; name=\"spec\"\r\n\r\n{}\r\n--x\r\n\
         Content-Disposition: form-data; name=\"stack-0\"; filename=\"a.nii\"\r\n\r\n",
        json!({ "tool": tool })
    );
    let mut connection = TcpStream::connect(server.running.addr).unwrap();
    for set in [TcpStream::set_read_timeout, TcpStream::set_write_timeout] {
        set(&connection, Some(Duration::from_secs(20))).unwrap();
    }
    let head = format!(
        "POST /api/v1/jobs HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n\
         Idempotency-Key: k\r\nContent-Type: multipart/form-data; boundary=x\r\n\
         Content-Length: {length}\r\n\r\n{start}"
    );
    connection.write_all(head.as_bytes()).unwrap();
    (connection, length - start.len())
}

/// Reads one answer, whose JSON error ends with two braces.
fn read_answer(connection: &mut TcpStream) -> String {
    let mut answer = Vec::new();
    let mut piece = [0; 1024];
    while !answer.ends_with(b"}}") {
        let count = connection.read(&mut piece).expect("the answer arrives");
        assert_ne!(
            count,
            0,
            "closed after {}",
            String::from_utf8_lossy(&answer)
        );
        answer.extend_from_slice(&piece[..count]);
    }
    String::from_utf8(answer).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_reaches_a_client_that_first_sends_everything() {
    const MB: usize = 1024 * 1024;
    let server = TestServer::start_with(|config| config.max_upload_bytes = 50 * MB as u64).await;
    let token = server.token.clone();
    for (host, token, tool, length, status, reason) in [
        (
            "localhost",
            "wrong",
            "nesvor",
            40 * MB,
            "401",
            "invalid or revoked",
        ),
        (
            "localhost",
            &token,
            "nesvor",
            60 * MB,
            "413",
            "exceeds maxUploadBytes",
        ),
        (
            "localhost",
            &token,
            "none",
            40 * MB,
            "400",
            "unknown tool 'none'",
        ),
        (
            "other.example",
            &token,
            "nesvor",
            40 * MB,
            "421",
            "--allow-host",
        ),
    ] {
        let (mut connection, rest) = open_upload(&server, host, token, tool, length);
        let answer = tokio::task::spawn_blocking(move || {
            connection
                .write_all(&vec![0; rest])
                .expect("the server takes the whole upload");
            read_answer(&mut connection)
        });
        let answer = answer.await.unwrap();
        assert!(
            answer.starts_with(&format!("HTTP/1.1 {status}")),
            "{answer}"
        );
        assert!(answer.contains(reason), "{answer}");
    }
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_does_not_wait_for_the_rest_of_the_upload() {
    let server = TestServer::start().await;
    let (mut connection, _) = open_upload(&server, "localhost", "wrong", "nesvor", 40_000_000);
    let begin = std::time::Instant::now();
    let (answered, closed) = tokio::task::spawn_blocking(move || {
        read_answer(&mut connection);
        let answered = begin.elapsed();
        // The client stays silent: the server gives up and closes the connection.
        let _ = connection.read_to_end(&mut Vec::new());
        (answered, begin.elapsed())
    })
    .await
    .unwrap();
    assert!(answered < Duration::from_secs(3), "{answered:?}");
    assert!(closed < Duration::from_secs(15), "{closed:?}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_does_not_ask_for_an_upload_that_the_client_holds_back() {
    let server = TestServer::start().await;
    let mut connection = TcpStream::connect(server.running.addr).unwrap();
    let limit = Some(Duration::from_secs(20));
    connection.set_read_timeout(limit).unwrap();
    let head = "POST /api/v1/jobs HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong\r\n\
                Expect: 100-continue\r\nContent-Length: 40000000\r\n\r\n";
    let begin = std::time::Instant::now();
    let answer = tokio::task::spawn_blocking(move || {
        connection.write_all(head.as_bytes()).unwrap();
        let mut answer = String::new();
        let _ = connection.read_to_string(&mut answer);
        answer
    });
    let answer = answer.await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    // The server closes the connection at once and waits for nothing.
    assert!(begin.elapsed() < Duration::from_secs(4), "{answer}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refusal_stops_an_upload_over_http_2() {
    let data_dir = tempfile::tempdir().unwrap();
    let files = tls::load_or_create_self_signed(data_dir.path(), &[], &[]).unwrap();
    let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
    config.tls = TlsMode::Site {
        cert: files.cert,
        key: files.key,
    };
    let running = server::start(config).await.unwrap();
    let client = reqwest::Client::builder().danger_accept_invalid_certs(true);
    let sent = Arc::new(AtomicUsize::new(0));
    let count = sent.clone();
    // An upload without an end.
    let pieces = futures_util::stream::repeat_with(move || {
        count.fetch_add(1, Ordering::Relaxed);
        Ok::<_, std::io::Error>(vec![0; 16 * 1024])
    });
    let response = client
        .build()
        .unwrap()
        .post(format!("{}/api/v1/jobs", running.base_url("https")))
        .bearer_auth("wrong")
        .body(reqwest::Body::wrap_stream(pieces))
        .send()
        .await
        .unwrap();
    assert_eq!(response.version(), reqwest::Version::HTTP_2);
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");
    tokio::time::sleep(Duration::from_secs(1)).await;
    let before = sent.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(sent.load(Ordering::Relaxed), before, "the upload goes on");
    running.shutdown().await;
}

#[tokio::test]
async fn static_www() {
    let www = tempfile::tempdir().unwrap();
    std::fs::write(www.path().join("index.html"), "<html>hello</html>").unwrap();
    let server = TestServer::start_with(|config| {
        config.www = Some(www.path().to_path_buf());
    })
    .await;
    let response = server.client.get(server.url("/")).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["cross-origin-opener-policy"],
        "same-origin"
    );
    assert_eq!(
        response.headers()["cross-origin-embedder-policy"],
        "credentialless"
    );
    assert_eq!(response.text().await.unwrap(), "<html>hello</html>");
    let response = server
        .client
        .get(server.url("/api/v1/nothing"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    server.stop().await;
}

#[tokio::test]
async fn owners_idempotency_revocation_and_origin_rejection() {
    let server = TestServer::start().await;
    let paired: Value = server
        .client
        .post(server.url("/api/v1/pair"))
        .json(&json!({"code": TOKEN}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let other = paired["token"].as_str().unwrap();
    let files = [("stack-0", nifti_gz(1.0))];
    let job_spec = spec(1, 3000);
    let (a, b) = tokio::join!(
        server.post_key(&job_spec, &files, "lost-receipt"),
        server.post_key(&job_spec, &files, "lost-receipt")
    );
    let a: Value = a.json().await.unwrap();
    let b: Value = b.json().await.unwrap();
    assert_eq!(a["id"], b["id"]);
    assert_eq!(
        server
            .post_key(&spec(1, 4000), &files, "lost-receipt")
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        server
            .post_key(&job_spec, &[("stack-0", nifti_gz(9.0))], "lost-receipt")
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let id = a["id"].as_str().unwrap();
    assert_eq!(
        server
            .client
            .get(server.url("/api/v1/jobs"))
            .bearer_auth(TOKEN)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    for path in [
        format!("/api/v1/jobs/{id}"),
        format!("/api/v1/jobs/{id}/events"),
        format!("/api/v1/jobs/{id}/outputs/volume.nii.gz"),
    ] {
        assert_eq!(
            server
                .client
                .get(server.url(&path))
                .bearer_auth(other)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            server
                .client
                .get(format!("{}?token={}", server.url(&path), server.token))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        server
            .client
            .post(server.url(&format!("/api/v1/jobs/{id}/cancel")))
            .bearer_auth(other)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        server
            .client
            .delete(server.url(&format!("/api/v1/jobs/{id}")))
            .bearer_auth(other)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        server
            .client
            .post(server.url("/api/v1/pair"))
            .header("Origin", "https://evil.example")
            .json(&json!({"code": TOKEN}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let mine: Value = server
        .get("/api/v1/jobs")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mine["jobs"].as_array().unwrap().len(), 1);
    let theirs: Value = server
        .client
        .get(server.url("/api/v1/jobs"))
        .bearer_auth(other)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(theirs["jobs"].as_array().unwrap().len(), 0);
    assert_eq!(
        server
            .client
            .delete(server.url("/api/v1/session"))
            .bearer_auth(other)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        server
            .client
            .get(server.url("/api/v1/jobs"))
            .bearer_auth(other)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    server.stop().await;
}

#[tokio::test]
async fn restart_preserves_results_identity_and_retention() {
    let mut server = TestServer::start().await;
    let files = [("stack-0", nifti_gz(1.0))];
    let receipt: Value = server
        .post_key(&spec(1, 100), &files, "restart-key")
        .await
        .json()
        .await
        .unwrap();
    let id = receipt["id"].as_str().unwrap();
    wait_for_status(&server, id, "succeeded").await;
    server.running.shutdown().await;
    let root = server._data_dir.path().join("jobs");
    std::fs::create_dir_all(root.join("orphan/in")).unwrap();
    std::fs::write(root.join("orphan/in/patient"), "unacknowledged upload").unwrap();
    server.running = server::start(ServeConfig::simulated(
        server._data_dir.path().to_path_buf(),
        TOKEN,
    ))
    .await
    .unwrap();
    let result = server
        .get(&format!("/api/v1/jobs/{id}/outputs/volume.nii.gz"))
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), StatusCode::OK);
    let retry: Value = server
        .post_key(&spec(1, 100), &files, "restart-key")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(retry["id"], id);
    assert!(!root.join("orphan").exists());
    server.running.shutdown().await;
    let path = root.join(id).join("job.json");
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    record["state"] = json!("running");
    record["view"]["status"] = json!("running");
    record["view"]["finishedAt"] = Value::Null;
    std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
    server.running = server::start(ServeConfig::simulated(
        server._data_dir.path().to_path_buf(),
        TOKEN,
    ))
    .await
    .unwrap();
    let interrupted = wait_for_status(&server, id, "failed").await;
    assert_eq!(interrupted["error"]["code"], "interrupted");
    server.running.shutdown().await;
    let mut config = ServeConfig::simulated(server._data_dir.path().to_path_buf(), TOKEN);
    config.retain = Duration::ZERO;
    server.running = server::start(config).await.unwrap();
    server.running.store.sweep().await;
    assert!(!root.join(id).exists());
    server.stop().await;
}

#[tokio::test]
async fn a_second_server_cannot_reconcile_an_active_data_directory() {
    let server = TestServer::start().await;
    let config = ServeConfig::simulated(server._data_dir.path().to_path_buf(), TOKEN);
    assert!(server::start(config)
        .await
        .err()
        .unwrap()
        .to_string()
        .contains("already in use"));
    server.stop().await;
}

/// Sends a raw HTTP request over a real TCP connection and returns the response.
async fn send_raw(addr: std::net::SocketAddr, request: String) -> String {
    tokio::task::spawn_blocking(move || {
        let mut stream = TcpStream::connect(addr).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut response = String::new();
        let _ = stream.read_to_string(&mut response);
        response
    })
    .await
    .unwrap()
}

fn raw_http(method: &str, target: &str, version: &str, headers: &[&str], body: &str) -> String {
    let mut lines = vec![format!("{method} {target} {version}")];
    lines.extend(headers.iter().map(|header| (*header).to_string()));
    if !body.is_empty() {
        lines.push(format!("Content-Length: {}", body.len()));
    }
    lines.push("Connection: close".to_string());
    lines.push(String::new());
    lines.push(body.to_string());
    lines.join("\r\n")
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_http_checks_the_host_name_on_every_route() {
    let www = tempfile::tempdir().unwrap();
    std::fs::write(www.path().join("index.html"), "<html>bundled</html>").unwrap();

    // Invalid --allow-host values are refused before start-up creates state.
    for bad in [
        "https://proxy.example",
        "proxy.example:8765",
        "proxy.example/api",
    ] {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let mut config = ServeConfig::simulated(data_dir.clone(), TOKEN);
        config.allow_hosts = vec![bad.to_string()];
        assert!(
            server::start(config)
                .await
                .err()
                .unwrap()
                .to_string()
                .contains("--allow-host"),
            "{bad}"
        );
        assert!(!data_dir.exists(), "{bad}: data_dir should not be created");
    }

    for strict_origins in [false, true] {
        let www_path = www.path().to_path_buf();
        let server = TestServer::start_with(|config| {
            config.www = Some(www_path);
            config.strict_origins = strict_origins;
            config.single_owner = true;
            config.allow_origins = vec!["https://app.example".to_string()];
            config.allow_hosts = vec!["proxy.example".to_string()];
        })
        .await;
        let addr = server.running.addr;
        let auth = format!("Authorization: Bearer {}", server.token);

        // Own host passes on API and static page.
        for (target, host) in [
            ("/api/v1/info", "localhost:19999"),
            ("/", "proxy.example:8765"),
        ] {
            let header = format!("Host: {host}");
            let ok = send_raw(addr, raw_http("GET", target, "HTTP/1.1", &[&header], "")).await;
            assert!(
                ok.starts_with("HTTP/1.1 200 "),
                "strict={strict_origins} {target} {host}: {ok}"
            );
        }

        // Empty host with port and missing Host with absolute target return 400.
        for (version, target, headers) in [
            ("HTTP/1.1", "/api/v1/info", vec!["Host: :8765"]),
            ("HTTP/1.1", "http://localhost:19999/api/v1/info", vec![]),
            ("HTTP/1.0", "http://localhost:19999/api/v1/info", vec![]),
        ] {
            let bad = send_raw(addr, raw_http("GET", target, version, &headers, "")).await;
            assert!(
                bad.starts_with("HTTP/1.1 400 ") || bad.starts_with("HTTP/1.0 400 "),
                "{version} {target} {headers:?}: {bad}"
            );
        }

        // One refusal case each: static page, API GET/POST, preflight, projects, PACS,
        // and --allow-origin host (which must not grant Host access).
        for (method, target, headers, body) in [
            ("GET", "/", vec!["Host: other.example:8765"], ""),
            (
                "GET",
                "/api/v1/info",
                vec![
                    "Host: other.example:8765",
                    "Origin: http://other.example:8765",
                ],
                "",
            ),
            ("GET", "/api/v1/info", vec!["Host: app.example:8765"], ""),
            (
                "POST",
                "/api/v1/jobs",
                vec![
                    "Host: other.example:8765",
                    "Origin: http://other.example:8765",
                    &auth,
                ],
                "{}",
            ),
            (
                "OPTIONS",
                "/api/v1/jobs",
                vec![
                    "Host: other.example:8765",
                    "Origin: http://other.example:8765",
                    "Access-Control-Request-Method: POST",
                ],
                "",
            ),
            (
                "GET",
                "/api/v1/projects",
                vec!["Host: other.example:8765", &auth],
                "",
            ),
            (
                "POST",
                "/api/v1/dicom/searches",
                vec!["Host: other.example:8765", &auth],
                "{}",
            ),
        ] {
            let answer = send_raw(addr, raw_http(method, target, "HTTP/1.1", &headers, body)).await;
            let lower = answer.to_ascii_lowercase();
            assert!(
                answer.starts_with("HTTP/1.1 421 "),
                "strict={strict_origins} {method} {target}: {answer}"
            );
            assert!(lower.contains("cache-control: no-store\r\n"), "{answer}");
            assert!(!lower.contains("access-control-allow-origin:"), "{answer}");
            assert!(answer.contains("--allow-host"), "{answer}");
            let (_, resp_body) = answer.split_once("\r\n\r\n").unwrap();
            assert!(!resp_body.contains("other.example"), "{resp_body}");
            assert!(!resp_body.contains("app.example"), "{resp_body}");
            if target.contains("/api/v1/") {
                let parsed: Value = serde_json::from_str(resp_body).expect("JSON error");
                assert_eq!(parsed["error"]["code"], "host-not-allowed");
            } else {
                assert!(
                    lower.contains("content-type: text/plain; charset=utf-8\r\n"),
                    "{answer}"
                );
                assert!(!resp_body.contains("bundled"), "{resp_body}");
            }
        }

        server.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_hostname_env_is_ignored_and_allow_host_is_repeatable() {
    let data_dir = tempfile::tempdir().unwrap();
    struct ChildGuard(std::process::Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut child = ChildGuard(
        std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
            .args([
                "serve",
                "--runner",
                "simulate",
                "--insecure-http",
                "--listen",
                "127.0.0.1:0",
                "--data-dir",
                data_dir.path().to_str().unwrap(),
                "--token",
                TOKEN,
                "--allow-host",
                "first-extra.example",
                "--allow-host",
                "second-extra.example",
            ])
            .env("HOSTNAME", "wrong-env.example")
            .env("COMPUTERNAME", "wrong-env.example")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn neurodesk-compute"),
    );

    let stdout = child.0.stdout.take().expect("piped stdout");
    let (addr_tx, addr_rx) = tokio::sync::oneshot::channel();
    let drain = std::thread::spawn(move || {
        use std::io::BufRead;
        let mut addr_tx = Some(addr_tx);
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            if let Some(rest) = line.trim().strip_prefix("http://") {
                if let Ok(addr) = rest.parse::<std::net::SocketAddr>() {
                    if let Some(tx) = addr_tx.take() {
                        let _ = tx.send(addr);
                    }
                }
            }
        }
    });
    let addr: std::net::SocketAddr = tokio::time::timeout(Duration::from_secs(15), addr_rx)
        .await
        .expect("timed out waiting for listening address")
        .expect("neurodesk-compute did not print a listening address");
    let port = addr.port();

    let ready = async {
        for _ in 0..50 {
            let check = tokio::task::spawn_blocking(move || {
                let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).ok()?;
                stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
                stream
                    .set_write_timeout(Some(Duration::from_secs(2)))
                    .ok()?;
                stream
                    .write_all(
                        b"GET /api/v1/info HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                    )
                    .ok()?;
                let mut buf = String::new();
                stream.read_to_string(&mut buf).ok()?;
                Some(buf.starts_with("HTTP/1.1 200 "))
            })
            .await
            .unwrap();
            if check == Some(true) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        false
    }
    .await;
    assert!(ready, "neurodesk-compute did not answer on {addr}");

    let wrong = send_raw(
        addr,
        raw_http(
            "GET",
            "/api/v1/info",
            "HTTP/1.1",
            &["Host: wrong-env.example:8765"],
            "",
        ),
    )
    .await;
    assert!(wrong.starts_with("HTTP/1.1 421 "), "{wrong}");

    for host in ["first-extra.example:8765", "second-extra.example:8765"] {
        let header = format!("Host: {host}");
        let ok = send_raw(
            addr,
            raw_http("GET", "/api/v1/info", "HTTP/1.1", &[&header], ""),
        )
        .await;
        assert!(ok.starts_with("HTTP/1.1 200 "), "{host}: {ok}");
    }
    if let Some(real_host) = compute_server::detect::hostname() {
        let header = format!("Host: {real_host}:{port}");
        let ok = send_raw(
            addr,
            raw_http("GET", "/api/v1/info", "HTTP/1.1", &[&header], ""),
        )
        .await;
        assert!(ok.starts_with("HTTP/1.1 200 "), "{real_host}: {ok}");
    }
    drop(child);
    let _ = drain.join();
}

#[tokio::test]
async fn https_with_self_signed_certificate_still_serves_alias_names_on_all_routes() {
    let data_dir = tempfile::tempdir().unwrap();
    let www = tempfile::tempdir().unwrap();
    std::fs::write(www.path().join("index.html"), "<html>https-page</html>").unwrap();
    let alias = "alias-cert.example";
    let files = tls::load_or_create_self_signed(data_dir.path(), &[alias.into()], &[]).unwrap();
    let cert_pem = std::fs::read(&files.cert).unwrap();
    let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
    config.www = Some(www.path().to_path_buf());
    config.tls = TlsMode::Site {
        cert: files.cert,
        key: files.key,
    };
    let running = server::start(config).await.unwrap();
    let cert = reqwest::Certificate::from_pem(&cert_pem).expect("pem cert");
    let client = reqwest::Client::builder()
        .add_root_certificate(cert)
        .resolve(alias, running.addr)
        .build()
        .unwrap();
    let base = format!("https://{alias}:{}", running.addr.port());
    let page = client.get(format!("{base}/")).send().await.unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.text().await.unwrap(), "<html>https-page</html>");
    let info = client
        .get(format!("{base}/api/v1/info"))
        .header("Origin", &base)
        .send()
        .await
        .unwrap();
    assert_eq!(info.status(), StatusCode::OK);
    assert_eq!(info.headers()["access-control-allow-origin"], base);
    running.shutdown().await;
}

#[tokio::test]
async fn insecure_http_refuses_non_loopback_and_leaves_no_data_dir() {
    for listen in [
        "0.0.0.0:8765",
        "[::]:8765",
        "192.168.1.20:8765",
        "10.0.0.5:8765",
        "[fd00::1]:8765",
        "compute.example:8765",
        "foo.localhost:8765",
        "[::ffff:127.0.0.1]:8765",
    ] {
        let parent = tempfile::tempdir().unwrap();
        let data_dir = parent.path().join("fresh-data");
        let mut config = ServeConfig::simulated(data_dir.clone(), TOKEN);
        config.listen = listen.to_string();
        let error = server::start(config)
            .await
            .err()
            .unwrap_or_else(|| panic!("expected {listen} to be refused"))
            .to_string();
        assert!(
            error.contains("--insecure-http")
                && error.contains("127.0.0.1:<port>")
                && error.contains("SSH tunnel")
                && error.contains("HTTPS"),
            "{listen}: {error}"
        );
        assert!(
            !data_dir.exists(),
            "{listen}: refused start created {}",
            data_dir.display()
        );
    }

    // CLI binary must also refuse before creating --data-dir.
    // Use port 0 with a bounded wait and ChildGuard so a broken refusal cannot hang.
    for listen in ["0.0.0.0:0", "[::]:0", "192.168.1.20:0", "compute.example:0"] {
        let parent = tempfile::tempdir().unwrap();
        let data_dir = parent.path().join("cli-fresh-data");
        let mut child = ChildGuard(
            std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
                .args([
                    "serve",
                    "--runner",
                    "simulate",
                    "--insecure-http",
                    "--listen",
                    listen,
                    "--data-dir",
                    data_dir.to_str().unwrap(),
                ])
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .expect("spawn neurodesk-compute"),
        );
        let mut stdout = child.0.stdout.take().expect("piped stdout");
        let mut stderr = child.0.stderr.take().expect("piped stderr");
        let out_thread = std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = stdout.read_to_string(&mut buf);
            buf
        });
        let err_thread = std::thread::spawn(move || {
            let mut buf = String::new();
            let _ = stderr.read_to_string(&mut buf);
            buf
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        let status = loop {
            if let Some(status) = child.0.try_wait().expect("poll child") {
                break status;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{listen}: refused serve did not exit within 15s"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let text = format!(
            "{}{}",
            out_thread.join().unwrap_or_default(),
            err_thread.join().unwrap_or_default()
        );
        assert_eq!(status.code(), Some(1), "{listen}\n{text}");
        assert!(
            text.contains("--insecure-http")
                && text.contains("SSH tunnel")
                && text.contains("HTTPS"),
            "{listen}\n{text}"
        );
        assert!(
            !data_dir.exists(),
            "{listen}: CLI start left data dir behind at {}",
            data_dir.display()
        );
    }
}

#[tokio::test]
async fn insecure_http_allows_loopback_and_https_allows_any_address() {
    for listen in ["127.0.0.1:0", "localhost:0"] {
        let data_dir = tempfile::tempdir().unwrap();
        let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
        config.listen = listen.to_string();
        let running = server::start(config)
            .await
            .unwrap_or_else(|error| panic!("{listen} should be allowed: {error}"));
        assert!(
            running.addr.ip().is_loopback(),
            "{listen} bound {}",
            running.addr
        );
        running.shutdown().await;
    }

    // 127.0.0.0/8 and [::1] always pass validation, and bind where the OS configures them
    // (macOS does not alias 127.0.1.1 on lo0 by default, and some hosts lack IPv6).
    for listen in ["127.0.1.1:0", "[::1]:0"] {
        let data_dir = tempfile::tempdir().unwrap();
        let mut config = ServeConfig::simulated(data_dir.path().to_path_buf(), TOKEN);
        config.listen = listen.to_string();
        server::validate(&config, &[])
            .unwrap_or_else(|error| panic!("{listen} must pass validation: {error}"));
        if std::net::TcpListener::bind(listen).is_ok() {
            let running = server::start(config)
                .await
                .unwrap_or_else(|error| panic!("{listen} starts: {error}"));
            assert!(
                running.addr.ip().is_loopback(),
                "{listen} bound {}",
                running.addr
            );
            running.shutdown().await;
        }
    }

    // HTTPS on 0.0.0.0 remains allowed and unchanged.
    let tls_dir = tempfile::tempdir().unwrap();
    let files =
        tls::load_or_create_self_signed(tls_dir.path(), &["localhost".into()], &[]).unwrap();
    let mut https = ServeConfig::simulated(tls_dir.path().to_path_buf(), TOKEN);
    https.listen = "0.0.0.0:0".to_string();
    https.tls = TlsMode::Site {
        cert: files.cert,
        key: files.key,
    };
    let running = server::start(https)
        .await
        .expect("HTTPS on 0.0.0.0:0 must still start");
    assert!(running.addr.ip().is_unspecified(), "bound {}", running.addr);
    running.shutdown().await;
}

struct ChildGuard(std::process::Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn insecure_http_prints_only_loopback_urls_and_tunnel_command() {
    let lan_ips: Vec<String> = compute_server::detect::local_ipv4_addresses()
        .into_iter()
        .filter(|ip| !ip.is_loopback())
        .map(|ip| ip.to_string())
        .collect();

    for listen in ["127.0.0.1:0", "localhost:0"] {
        let data_dir = tempfile::tempdir().unwrap();
        let mut child = ChildGuard(
            std::process::Command::new(env!("CARGO_BIN_EXE_neurodesk-compute"))
                .args([
                    "serve",
                    "--runner",
                    "simulate",
                    "--insecure-http",
                    "--listen",
                    listen,
                    "--data-dir",
                    data_dir.path().to_str().unwrap(),
                    "--token",
                    TOKEN,
                ])
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("spawn neurodesk-compute"),
        );
        let stdout = child.0.stdout.take().expect("piped stdout");
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let drain = std::thread::spawn(move || {
            use std::io::BufRead;
            let mut lines = Vec::new();
            let mut done_tx = Some(done_tx);
            for line in std::io::BufReader::new(stdout)
                .lines()
                .map_while(Result::ok)
            {
                let finished = line.starts_with("press Ctrl+C");
                lines.push(line);
                if finished {
                    if let Some(tx) = done_tx.take() {
                        let _ = tx.send(lines);
                    }
                    break;
                }
            }
        });
        let lines = tokio::time::timeout(Duration::from_secs(15), done_rx)
            .await
            .expect("timed out waiting for startup summary")
            .expect("server exited before printing startup summary");
        drop(child);
        let _ = drain.join();

        let text = lines.join("\n");
        let urls: Vec<&str> = lines
            .iter()
            .skip_while(|line| line.as_str() != "listening on:")
            .skip(1)
            .take_while(|line| line.starts_with("  "))
            .map(|line| line.trim())
            .collect();
        assert_eq!(
            urls.len(),
            1,
            "{listen}: expected one loopback URL:\n{text}"
        );
        let rest = urls[0]
            .strip_prefix("http://")
            .unwrap_or_else(|| panic!("{listen}: expected http:// URL: {}", urls[0]));
        let bound: std::net::SocketAddr = rest
            .parse()
            .unwrap_or_else(|error| panic!("{listen}: invalid URL socket {}: {error}", urls[0]));
        assert!(
            bound.ip().is_loopback(),
            "{listen}: non-loopback URL {bound}"
        );
        for lan in &lan_ips {
            assert!(
                !urls[0].contains(lan),
                "{listen}: printed LAN IP {lan}:\n{text}"
            );
        }
        let expected_tunnel = if bound.is_ipv6() {
            format!("ssh -N -L '{}:{bound}' <user>@<this server>", bound.port())
        } else {
            format!("ssh -N -L {}:{bound} <user>@<this server>", bound.port())
        };
        assert_eq!(
            lines
                .iter()
                .filter(|line| line.contains("ssh -N -L"))
                .count(),
            1,
            "{listen}: expected one tunnel line:\n{text}"
        );
        assert!(
            text.contains(&expected_tunnel),
            "{listen}: missing '{expected_tunnel}':\n{text}"
        );
    }
}
