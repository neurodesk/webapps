# compute-server: build, test and lint the neurodesk-compute server.
# `make help` lists targets.
VERSION ?= $(shell sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml)
BIN = target/release/neurodesk-compute

.PHONY: help build test lint fmt conformance pacs-orthanc run-simulated clean

help:
	@echo "build          release build -> $(BIN)"
	@echo "test           cargo test (unit + integration, simulate runner only)"
	@echo "lint           cargo clippy --all-targets -- -D warnings"
	@echo "fmt            cargo fmt --check"
	@echo "conformance    run the Node protocol suites (v1, HPC and PACS) against $(BIN); needs node and curl"
	@echo "pacs-orthanc   run the two-Orthanc 150-instance integration suite against $(BIN) and the reference server; needs docker"
	@echo "run-simulated  serve the placeholder tool on http://127.0.0.1:8765 with token 'dev'"
	@echo "clean          remove target/ and dist/"

build:
	cargo build --release
	@echo "built $(BIN) ($(VERSION))"

test:
	cargo test

lint:
	cargo clippy --all-targets -- -D warnings

fmt:
	cargo fmt --check

conformance: build
	scripts/conformance.sh $(abspath $(BIN))

pacs-orthanc: build
	COMPUTE_SERVER_BINARY=$(abspath $(BIN)) node --test ../../test/remote-compute-pacs-orthanc.smoke.mjs
	COMPUTE_SERVER_BINARY=$(abspath $(BIN)) node --test ../../test/pacs-stage2-orthanc.smoke.mjs
	COMPUTE_SERVER_BINARY=$(abspath $(BIN)) node --test ../../test/pacs-stage3-orthanc-viewer.smoke.mjs
	COMPUTE_SERVER_BINARY=$(abspath $(BIN)) node --test ../../test/pacs-stage4-orthanc-seg-sr.smoke.mjs

run-simulated:
	cargo run -- serve --runner simulate --insecure-http --listen 127.0.0.1:8765 --token dev

clean:
	cargo clean
	rm -rf dist
