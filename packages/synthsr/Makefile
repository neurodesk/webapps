CRATE = wasm/target/wasm32-unknown-unknown/release/synthsr_wasm.wasm

.PHONY: wasm test
wasm:
	cd wasm && RUSTFLAGS="-C link-arg=--max-memory=2147483648" cargo build --locked --release --target wasm32-unknown-unknown
	wasm-opt -O3 $(CRATE) -o src/synthsr.wasm
	@ls -l src/synthsr.wasm

test:
	node --test test/*.test.js
