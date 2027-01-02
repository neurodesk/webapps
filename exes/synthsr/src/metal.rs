// Native Metal executor for SynthSR v2, backed by `neurodesk-synth-common::metal`.
use neurodesk_synth_common::metal::{Session as CommonSession, UnetConfig};

const GRAPH: &str = include_str!("../../../packages/synthsr/src/gpu-model.json");

const CONFIG: UnetConfig = UnetConfig {
    output_channels: 1,
    pad_conv_channels: false,
    transpose_output: false,
    contract_name: "SynthSR",
};

pub struct Session(CommonSession);

impl Session {
    pub fn new(model: &[u8], dims: [usize; 3]) -> Result<Self, String> {
        CommonSession::new(GRAPH, model, dims, CONFIG).map(Self)
    }

    pub fn run(&self, input: &[f32]) -> Result<Vec<f32>, String> {
        self.0.run(input)
    }
}
