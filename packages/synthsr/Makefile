# max-memory (2 GB) and pinned toolchain (rustc 1.100.1, binaryen version_117) are enforced in
# exes/synth-common/scripts/build-wasm.mjs so the committed module is checkout-path independent.
.PHONY: wasm check-wasm test
wasm:
	node ../../exes/synth-common/scripts/build-wasm.mjs synthsr

check-wasm:
	node ../../exes/synth-common/scripts/build-wasm.mjs synthsr --check

test:
	node --test test/*.test.js
