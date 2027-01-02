// Verify the embedded model against packages/synthsr/model.manifest.json before compiling.
fn main() {
    neurodesk_synth_common::cli::verify_embedded_model(
        "../../packages/synthsr/model.manifest.json",
        "SYNTHSR",
    );
}
