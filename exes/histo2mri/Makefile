.PHONY: build test lint fmt wasm parity

# Native parity CLI (histo2mri-parity run ...).
build:
	cargo build --release -p histo2mri-parity

test:
	cargo test --workspace

lint:
	cargo clippy --workspace --all-targets -- -D warnings
	cargo clippy -p histo2mri-wasm --target wasm32-unknown-unknown -- -D warnings
	cargo fmt --all --check

fmt:
	cargo fmt --all

# WebAssembly module (+simd128, see .cargo/config.toml) into packages/histo2mri/wasm.
wasm:
	cd ../.. && pnpm --filter @neurodesk/histo2mri build:wasm

# Native parity of Steps 1A-1D and the export with the histo2mri v0.1.1 container fixtures.
# HISTO2MRI_PARITY_FIXTURES_DIR is the parity set described in the README (never committed).
parity: build
	@test -n "$(HISTO2MRI_PARITY_FIXTURES_DIR)" || (echo "set HISTO2MRI_PARITY_FIXTURES_DIR" && false)
	./scripts/parity.sh "$(HISTO2MRI_PARITY_FIXTURES_DIR)"
