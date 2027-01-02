// Verify the embedded model against packages/synthseg/model.manifest.json before compiling.
fn main() {
    neurodesk_synth_common::cli::verify_embedded_model(
        "../../packages/synthseg/model.manifest.json",
        "SYNTHSEG",
    );
}
