//! `neurodesk-compute cryo-em`: a first `slurm.json` written from what
//! `sinfo` (and optionally `scontrol show partition`) reports, so a cluster
//! user does not write one by hand.

use std::collections::BTreeMap;
use std::path::Path;

/// Default CPUs per profile when the partition offers at least this many.
pub const DEFAULT_CPUS: u32 = 8;
/// Default CPU profile memory (32 GiB) in MiB.
pub const DEFAULT_CPU_MEMORY_MB: u64 = 32 * 1024;
/// Default GPU profile memory (64 GiB) in MiB.
pub const DEFAULT_GPU_MEMORY_MB: u64 = 64 * 1024;
/// `refine3d` with 1 GPU needs 3 MPI ranks with at least one CPU each.
pub const MIN_GPU_CPUS: u32 = 3;
/// Minimum CPUs for CPU steps.
pub const MIN_CPU_CPUS: u32 = 1;
/// Minimum memory (1 GiB in MiB) quickstart will write into a profile.
pub const MIN_MEMORY_MB: u64 = 1024;

/// One node shape line from `sinfo -h -o "%P %G %c %m"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeShape {
    /// Whether this line's GRES includes a `gpu` entry.
    pub has_gpu: bool,
    /// CPUs per node (`%c`), stripped of any trailing `+`.
    pub cpus: Option<u32>,
    /// Memory per node in MiB (`%m`), stripped of any trailing `+`.
    pub memory_mb: Option<u64>,
}

/// Partition resource limits read from `scontrol show partition -o`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PartitionLimits {
    /// `MaxMemPerNode` in MiB (`None` if `UNLIMITED` or absent).
    pub max_mem_per_node_mb: Option<u64>,
    /// `MaxMemPerCPU` in MiB (`None` if `UNLIMITED` or absent).
    pub max_mem_per_cpu_mb: Option<u64>,
    /// `MaxCPUsPerNode` (`None` if `UNLIMITED` or absent).
    pub max_cpus_per_node: Option<u32>,
}

/// Partitions read from `sinfo -h -o "%P %G %c %m"`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Partitions {
    /// The cluster's default partition (marked `*`), if any.
    pub default: Option<String>,
    /// The default partition, when it has no GPUs; else the first without GPUs.
    pub cpu: Option<String>,
    /// Partitions with a `gpu` GRES, in `sinfo` order.
    pub gpu: Vec<String>,
    /// Node shapes reported per partition name.
    pub shapes: BTreeMap<String, Vec<NodeShape>>,
}

fn parse_count(token: Option<&str>) -> Option<u32> {
    let text = token?.trim().trim_end_matches('+');
    if text.is_empty() || text.eq_ignore_ascii_case("UNLIMITED") {
        return None;
    }
    text.parse::<u32>().ok()
}

fn parse_memory_mb(token: Option<&str>) -> Option<u64> {
    let text = token?.trim().trim_end_matches('+');
    if text.is_empty() || text.eq_ignore_ascii_case("UNLIMITED") {
        return None;
    }
    if let Some(digits) = text.strip_suffix(['M', 'm']) {
        return digits.parse::<u64>().ok();
    }
    if let Some(digits) = text.strip_suffix(['G', 'g']) {
        return digits.parse::<u64>().ok()?.checked_mul(1024);
    }
    if let Some(digits) = text.strip_suffix(['T', 't']) {
        return digits.parse::<u64>().ok()?.checked_mul(1024 * 1024);
    }
    text.parse::<u64>().ok()
}

/// Parses `sinfo -h -o "%P %G %c %m"` (and older 2-column `"%P %G"`): one line
/// per partition and node shape, the default partition marked with `*`, GRES
/// `(null)` when a node has none, CPUs and MiB optionally suffixed with `+`.
pub fn partitions(sinfo: &str) -> Partitions {
    let mut default = None;
    let mut cpu_only: Vec<String> = Vec::new();
    let mut gpu: Vec<String> = Vec::new();
    let mut shapes: BTreeMap<String, Vec<NodeShape>> = BTreeMap::new();
    for line in sinfo.lines() {
        let mut fields = line.split_whitespace();
        let Some(name) = fields.next() else { continue };
        let gres = fields.next().unwrap_or("");
        let cpus = parse_count(fields.next());
        let memory_mb = parse_memory_mb(fields.next());
        let marked = name.ends_with('*');
        let name = name.trim_end_matches('*').to_string();
        if name.is_empty() {
            continue;
        }
        let has_gpu = gres.split(',').any(|entry| entry.starts_with("gpu"));
        shapes.entry(name.clone()).or_default().push(NodeShape {
            has_gpu,
            cpus,
            memory_mb,
        });
        if has_gpu {
            if !gpu.contains(&name) {
                gpu.push(name.clone());
            }
        } else if !cpu_only.contains(&name) {
            cpu_only.push(name.clone());
        }
        if marked {
            default = Some(name);
        }
    }
    cpu_only.retain(|name| !gpu.contains(name));
    let cpu = match &default {
        Some(name) if cpu_only.contains(name) => Some(name.clone()),
        _ => cpu_only.into_iter().next(),
    };
    Partitions {
        default,
        cpu,
        gpu,
        shapes,
    }
}

/// Parses `scontrol show partition -o` (or multi-line `scontrol show partition`)
/// for `MaxMemPerNode`, `MaxMemPerCPU`, and `MaxCPUsPerNode`.
pub fn partition_limits(scontrol: &str) -> BTreeMap<String, PartitionLimits> {
    let mut out: BTreeMap<String, PartitionLimits> = BTreeMap::new();
    let mut current: Option<String> = None;
    for token in scontrol.split_whitespace() {
        if let Some(name) = token.strip_prefix("PartitionName=") {
            if !name.is_empty() {
                out.entry(name.to_string()).or_default();
                current = Some(name.to_string());
            }
            continue;
        }
        let Some(name) = current.as_deref() else {
            continue;
        };
        let Some(limits) = out.get_mut(name) else {
            continue;
        };
        if let Some(value) = token.strip_prefix("MaxMemPerNode=") {
            limits.max_mem_per_node_mb = parse_memory_mb(Some(value));
        } else if let Some(value) = token.strip_prefix("MaxMemPerCPU=") {
            limits.max_mem_per_cpu_mb = parse_memory_mb(Some(value));
        } else if let Some(value) = token.strip_prefix("MaxCPUsPerNode=") {
            limits.max_cpus_per_node = parse_count(Some(value));
        }
    }
    out
}

/// CPUs and `--mem` value chosen for one generated profile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileSize {
    /// `--cpus-per-task`.
    pub cpus: u32,
    /// `--mem`, e.g. `32G` or `44G`.
    pub memory: String,
}

impl ProfileSize {
    /// Default CPU profile size (`8 CPUs, 32G`).
    pub fn default_cpu() -> Self {
        Self {
            cpus: DEFAULT_CPUS,
            memory: format!("{}G", DEFAULT_CPU_MEMORY_MB / 1024),
        }
    }

    /// Default GPU profile size (`8 CPUs, 64G`).
    pub fn default_gpu() -> Self {
        Self {
            cpus: DEFAULT_CPUS,
            memory: format!("{}G", DEFAULT_GPU_MEMORY_MB / 1024),
        }
    }
}

/// Sizes a CPU or GPU profile from what `partition` offers in `sinfo` and
/// `scontrol`, keeping today's defaults (`8 CPUs, 32G` / `8 CPUs, 64G`) where
/// they fit and never requesting more than the chosen partition can give.
/// Refuses partitions too small for RELION (fewer than 3 CPUs for the GPU
/// profile, 0 CPUs, or less than 1G memory).
pub fn size_profile(
    found: &Partitions,
    limits: &BTreeMap<String, PartitionLimits>,
    partition: Option<&str>,
    gpu: bool,
) -> Result<ProfileSize, String> {
    let target_cpus = DEFAULT_CPUS;
    let target_mem_mb = if gpu {
        DEFAULT_GPU_MEMORY_MB
    } else {
        DEFAULT_CPU_MEMORY_MB
    };
    let min_cpus = if gpu { MIN_GPU_CPUS } else { MIN_CPU_CPUS };
    let part_name = partition.or(found.default.as_deref());
    let part_limits = part_name
        .and_then(|name| limits.get(name))
        .cloned()
        .unwrap_or_default();
    let all_shapes = part_name
        .and_then(|name| found.shapes.get(name))
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let matching: Vec<&NodeShape> = if gpu {
        let gpu_shapes: Vec<&NodeShape> = all_shapes.iter().filter(|s| s.has_gpu).collect();
        if gpu_shapes.is_empty() {
            all_shapes.iter().collect()
        } else {
            gpu_shapes
        }
    } else {
        all_shapes.iter().collect()
    };

    let candidate = |shape: Option<&NodeShape>| -> (u32, u64) {
        let mut cpus = target_cpus;
        if let Some(node_cpus) = shape.and_then(|s| s.cpus) {
            cpus = cpus.min(node_cpus);
        }
        if let Some(max_cpus) = part_limits.max_cpus_per_node {
            cpus = cpus.min(max_cpus);
        }
        let mut mem_mb = target_mem_mb;
        if let Some(node_mem) = shape.and_then(|s| s.memory_mb) {
            mem_mb = mem_mb.min(node_mem);
        }
        if let Some(max_mem) = part_limits.max_mem_per_node_mb {
            mem_mb = mem_mb.min(max_mem);
        }
        if let Some(per_cpu) = part_limits.max_mem_per_cpu_mb {
            mem_mb = mem_mb.min(per_cpu.saturating_mul(u64::from(cpus)));
        }
        (cpus, mem_mb)
    };

    let (cpus, mem_mb) = if matching.is_empty() {
        candidate(None)
    } else {
        matching
            .into_iter()
            .map(|shape| candidate(Some(shape)))
            .max_by_key(|&(cpus, mem_mb)| {
                (
                    cpus >= min_cpus && mem_mb >= MIN_MEMORY_MB,
                    cpus >= min_cpus,
                    mem_mb,
                    cpus,
                )
            })
            .expect("matching is non-empty")
    };

    let label = part_name.unwrap_or("the default partition");
    let flag = if gpu {
        "--gpu-partition"
    } else {
        "--cpu-partition"
    };
    if cpus < min_cpus {
        return Err(if gpu {
            format!(
                "partition '{label}' offers {cpus} CPU(s) per node, which is too small for RELION (3D refinement needs at least {MIN_GPU_CPUS} CPUs); pass {flag} NAME to choose another partition"
            )
        } else {
            format!(
                "partition '{label}' offers {cpus} CPUs per node, which is too small for RELION; pass {flag} NAME to choose another partition"
            )
        });
    }
    if mem_mb < MIN_MEMORY_MB {
        return Err(format!(
            "partition '{label}' offers {mem_mb}M of memory per node (less than 1G), which is too small for RELION; pass {flag} NAME to choose another partition"
        ));
    }
    Ok(ProfileSize {
        cpus,
        memory: format!("{}G", mem_mb / 1024),
    })
}

/// Whether `APPTAINER_USERNS` asks for `--userns`.
pub fn env_userns(value: Option<&str>) -> bool {
    matches!(value.map(str::trim), Some("1" | "true" | "TRUE" | "True"))
}

/// Where, how large, and as whom the generated profiles run.
#[derive(Debug, Clone)]
pub struct Choice<'a> {
    /// Partition of the CPU steps (`None`: the cluster's default).
    pub cpu_partition: Option<&'a str>,
    /// Partition of the GPU steps.
    pub gpu_partition: &'a str,
    /// Sized CPU profile.
    pub cpu: ProfileSize,
    /// Sized GPU profile.
    pub gpu: ProfileSize,
    /// Slurm account of both profiles (`None`: the user's default).
    pub account: Option<&'a str>,
    /// Pass `--userns` to `apptainer exec`.
    pub userns: bool,
}

/// The RELION commands that run on a GPU; every other runs on the CPU profile.
const GPU_COMMANDS: [&str; 3] = ["class2d", "initialmodel", "refine3d"];
const CPU_COMMANDS: [&str; 8] = [
    "import",
    "motioncorr",
    "ctffind",
    "autopick",
    "extract",
    "select",
    "maskcreate",
    "postprocess",
];

/// A `slurm.json` sized for the RELION tutorial (up to 8 CPUs and 32G for CPU
/// steps, 1 GPU, up to 8 CPUs and 64G for GPU steps; capped to the partition).
pub fn config_json(apptainer: &Path, image: &Path, choice: &Choice) -> String {
    let profile = |partition: Option<&str>, size: &ProfileSize, gpus: u32, time: &str| {
        let mut value = serde_json::json!({
            "cpus": size.cpus,
            "gpus": gpus,
            "memory": size.memory,
            "time": time,
        });
        if let Some(partition) = partition {
            value["partition"] = partition.into();
        }
        if let Some(account) = choice.account {
            value["account"] = account.into();
        }
        value
    };
    let mut defaults = serde_json::Map::new();
    for command in CPU_COMMANDS {
        defaults.insert(command.into(), "cpu".into());
    }
    for command in GPU_COMMANDS {
        defaults.insert(command.into(), "gpu".into());
    }
    let mut config = serde_json::json!({
        "apptainer": apptainer,
        "image": { "path": image },
        "scratch": "$TMPDIR",
        "profiles": {
            "cpu": profile(choice.cpu_partition, &choice.cpu, 0, "12:00:00"),
            "gpu": profile(Some(choice.gpu_partition), &choice.gpu, 1, "24:00:00"),
        },
        "defaults": defaults,
    });
    if choice.userns {
        config["userns"] = true.into();
    }
    let mut text = serde_json::to_string_pretty(&config).expect("JSON value");
    text.push('\n');
    text
}

/// User-facing summary printed right after `cryo-em` writes `slurm.json`.
pub fn write_summary(
    config_path: &Path,
    found: &Partitions,
    choice: &Choice,
    explicit_cpu: bool,
    explicit_gpu: bool,
) -> String {
    let cpu_where = match (choice.cpu_partition, found.default.as_deref()) {
        (Some(name), _) => format!("{name} ({} CPUs, {})", choice.cpu.cpus, choice.cpu.memory),
        (None, Some(default)) => format!(
            "the default partition ({default}; {} CPUs, {})",
            choice.cpu.cpus, choice.cpu.memory
        ),
        (None, None) => format!(
            "the default partition ({} CPUs, {})",
            choice.cpu.cpus, choice.cpu.memory
        ),
    };
    let userns_note = if choice.userns {
        ", with Apptainer --userns enabled from APPTAINER_USERNS"
    } else {
        ""
    };
    let mut out = format!(
        "Wrote {}: CPU steps on {cpu_where}, GPU steps on {} (1 GPU, {} CPUs, {}){userns_note}.\n",
        config_path.display(),
        choice.gpu_partition,
        choice.gpu.cpus,
        choice.gpu.memory,
    );
    let other_gpus: Vec<&str> = found
        .gpu
        .iter()
        .map(String::as_str)
        .filter(|name| *name != choice.gpu_partition)
        .collect();
    if !explicit_cpu && found.cpu.is_none() {
        if !explicit_gpu && !other_gpus.is_empty() {
            out.push_str(&format!(
                "Every partition in sinfo reports GPUs, so CPU steps use the default partition (other GPU partitions: {}). To choose partitions yourself, edit {} or delete it and rerun with --cpu-partition NAME and --gpu-partition NAME.\n",
                other_gpus.join(", "),
                config_path.display(),
            ));
        } else {
            out.push_str(&format!(
                "Every partition in sinfo reports GPUs, so CPU steps use the default partition. To choose partitions yourself, edit {} or delete it and rerun with --cpu-partition NAME (and --gpu-partition NAME for GPU steps).\n",
                config_path.display(),
            ));
        }
    } else if !explicit_gpu && !other_gpus.is_empty() {
        out.push_str(&format!(
            "Other GPU partitions: {}. To use one, edit {} or delete it and rerun with --gpu-partition NAME.\n",
            other_gpus.join(", "),
            config_path.display(),
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::slurm::SlurmConfig;

    #[test]
    fn reads_partitions_and_node_shapes_from_sinfo() {
        let sinfo = "general* (null) 32+ 131072+\ngpu gpu:a100:4(S:0-1) 64 524288\ngpu gpu:v100:2 32 131072\nbigmem (null) 64 1048576\nvolta gpu:2,shard:8 16 65536\n";
        let found = partitions(sinfo);
        assert_eq!(found.default.as_deref(), Some("general"));
        assert_eq!(found.cpu.as_deref(), Some("general"));
        assert_eq!(found.gpu, vec!["gpu".to_string(), "volta".to_string()]);
        assert_eq!(
            found.shapes["general"],
            vec![NodeShape {
                has_gpu: false,
                cpus: Some(32),
                memory_mb: Some(131072),
            }]
        );
        assert_eq!(
            found.shapes["gpu"],
            vec![
                NodeShape {
                    has_gpu: true,
                    cpus: Some(64),
                    memory_mb: Some(524288),
                },
                NodeShape {
                    has_gpu: true,
                    cpus: Some(32),
                    memory_mb: Some(131072),
                },
            ]
        );
    }

    #[test]
    fn a_gpu_default_partition_leaves_the_cpu_steps_on_the_next_one() {
        let sinfo = "gpu* gpu:4 32 131072\nbatch (null) 16 65536\n";
        let found = partitions(sinfo);
        assert_eq!(found.default.as_deref(), Some("gpu"));
        assert_eq!(found.cpu.as_deref(), Some("batch"));
        assert_eq!(found.gpu, vec!["gpu".to_string()]);
        assert_eq!(partitions("gpu* gpu:4\n").cpu, None);
    }

    #[test]
    fn a_partition_with_some_gpu_nodes_counts_as_a_gpu_partition() {
        let found = partitions("mixed* (null) 8 16384\nmixed gpu:1 16 65536\n");
        assert_eq!(found.cpu, None);
        assert_eq!(found.gpu, vec!["mixed".to_string()]);
        // GPU profile sizes from the GPU shape (16 CPUs, 64G), not the CPU-only shape.
        let gpu_size = size_profile(&found, &BTreeMap::new(), Some("mixed"), true).unwrap();
        assert_eq!(
            gpu_size,
            ProfileSize {
                cpus: 8,
                memory: "64G".into(),
            }
        );
    }

    #[test]
    fn sizes_the_small_one_node_cluster_and_writes_valid_config() {
        // Real one-node cluster: 16 CPUs, 44 GiB (45056 MiB), 1 GPU; partitions
        // `cpu` (default) and `gpu` share the node so both report `gpu:1`.
        let sinfo = "cpu* gpu:1 16 45056\ngpu gpu:1 16 45056\n";
        let found = partitions(sinfo);
        assert_eq!(found.default.as_deref(), Some("cpu"));
        assert_eq!(found.cpu, None);
        assert_eq!(found.gpu, vec!["cpu".to_string(), "gpu".to_string()]);

        let limits = partition_limits(
            "PartitionName=cpu Default=YES MaxMemPerNode=UNLIMITED MaxCPUsPerNode=UNLIMITED\n\
             PartitionName=gpu Default=NO MaxMemPerNode=UNLIMITED MaxCPUsPerNode=UNLIMITED\n",
        );
        let cpu = size_profile(&found, &limits, found.cpu.as_deref(), false).unwrap();
        let gpu = size_profile(&found, &limits, Some(&found.gpu[0]), true).unwrap();
        assert_eq!(
            cpu,
            ProfileSize {
                cpus: 8,
                memory: "32G".into(),
            }
        );
        assert_eq!(
            gpu,
            ProfileSize {
                cpus: 8,
                memory: "44G".into(),
            }
        );

        let choice = Choice {
            cpu_partition: found.cpu.as_deref(),
            gpu_partition: &found.gpu[0],
            cpu,
            gpu,
            account: None,
            userns: env_userns(Some("1")),
        };
        let text = config_json(
            Path::new("/usr/bin/apptainer"),
            Path::new("/data/images/relion/relion_5.1.1.sif"),
            &choice,
        );
        let parsed = SlurmConfig::parse(&text).unwrap();
        assert!(parsed.userns);
        let cpu_prof = parsed.profiles.resolve("import", None).unwrap();
        assert_eq!(cpu_prof.partition, None);
        assert_eq!(cpu_prof.cpus, 8);
        assert_eq!(cpu_prof.gpus, 0);
        assert_eq!(cpu_prof.memory.as_deref(), Some("32G"));
        let gpu_prof = parsed.profiles.resolve("refine3d", None).unwrap();
        assert_eq!(gpu_prof.partition.as_deref(), Some("cpu"));
        assert_eq!(gpu_prof.cpus, 8);
        assert_eq!(gpu_prof.gpus, 1);
        assert_eq!(gpu_prof.memory.as_deref(), Some("44G"));

        let summary = write_summary(Path::new("/data/slurm.json"), &found, &choice, false, false);
        assert!(summary.contains("CPU steps on the default partition (cpu; 8 CPUs, 32G)"));
        assert!(summary.contains("GPU steps on cpu (1 GPU, 8 CPUs, 44G)"));
        assert!(summary.contains("with Apptainer --userns enabled from APPTAINER_USERNS"));
        assert!(summary.contains("Every partition in sinfo reports GPUs"));
        assert!(summary.contains("other GPU partitions: gpu"));
        assert!(summary.contains("--cpu-partition NAME"));
        assert!(summary.contains("--gpu-partition NAME"));
        assert!(summary.contains("edit /data/slurm.json or delete it and rerun"));
    }

    #[test]
    fn handles_plus_suffix_non_exact_gib_missing_values_and_partition_limits() {
        // Non-exact GiB floors so Slurm never refuses `--mem`.
        let found = partitions("small* gpu:1 6+ 45000+\n");
        let gpu = size_profile(&found, &BTreeMap::new(), Some("small"), true).unwrap();
        assert_eq!(
            gpu,
            ProfileSize {
                cpus: 6,
                memory: "43G".into(),
            }
        );

        // Missing %c and %m fall back to today's defaults.
        let missing = partitions("general* (null)\ngpu gpu:1 N/A (null)\n");
        assert_eq!(
            size_profile(&missing, &BTreeMap::new(), Some("general"), false).unwrap(),
            ProfileSize::default_cpu()
        );
        assert_eq!(
            size_profile(&missing, &BTreeMap::new(), Some("gpu"), true).unwrap(),
            ProfileSize::default_gpu()
        );

        // scontrol MaxMemPerNode, MaxMemPerCPU, and MaxCPUsPerNode cap the request.
        let big = partitions("big* (null) 64 262144\ngpu gpu:2 64 262144\n");
        let limits = partition_limits(
            "PartitionName=big MaxMemPerNode=16384 MaxCPUsPerNode=4\n\
             PartitionName=gpu MaxMemPerNode=UNLIMITED MaxMemPerCPU=4096 MaxCPUsPerNode=UNLIMITED\n",
        );
        assert_eq!(
            size_profile(&big, &limits, Some("big"), false).unwrap(),
            ProfileSize {
                cpus: 4,
                memory: "16G".into(),
            }
        );
        // 8 CPUs * 4096 MiB/CPU = 32768 MiB = 32G.
        assert_eq!(
            size_profile(&big, &limits, Some("gpu"), true).unwrap(),
            ProfileSize {
                cpus: 8,
                memory: "32G".into(),
            }
        );

        // Heterogeneous node shapes never mix CPUs from one node with memory from another.
        let hetero = partitions("gpu gpu:1 64 16384\ngpu gpu:1 4 131072\n");
        assert_eq!(
            size_profile(&hetero, &BTreeMap::new(), Some("gpu"), true).unwrap(),
            ProfileSize {
                cpus: 4,
                memory: "64G".into(),
            }
        );
    }

    #[test]
    fn refuses_partitions_too_small_for_relion() {
        let tiny_cpu = partitions("gpu* gpu:1 2 45056\n");
        let err = size_profile(&tiny_cpu, &BTreeMap::new(), Some("gpu"), true).unwrap_err();
        assert!(err.contains("too small for RELION"), "{err}");
        assert!(err.contains("at least 3 CPUs"), "{err}");
        assert!(err.contains("--gpu-partition"), "{err}");
        // CPU profile still accepts 2 CPUs (only refine3d needs >= 3).
        assert_eq!(
            size_profile(&tiny_cpu, &BTreeMap::new(), None, false).unwrap(),
            ProfileSize {
                cpus: 2,
                memory: "32G".into(),
            }
        );

        let tiny_mem = partitions("tiny* (null) 8 512\n");
        let err = size_profile(&tiny_mem, &BTreeMap::new(), Some("tiny"), false).unwrap_err();
        assert!(err.contains("512M"), "{err}");
        assert!(err.contains("less than 1G"), "{err}");
        assert!(err.contains("--cpu-partition"), "{err}");

        let capped_cpus = partitions("gpu gpu:1 16 65536\n");
        let limits = partition_limits("PartitionName=gpu MaxCPUsPerNode=2\n");
        let err = size_profile(&capped_cpus, &limits, Some("gpu"), true).unwrap_err();
        assert!(err.contains("at least 3 CPUs"), "{err}");
    }

    #[test]
    fn env_userns_parses_truthy_values_only() {
        for truthy in ["1", "true", "TRUE", "True", " 1 "] {
            assert!(env_userns(Some(truthy)), "{truthy}");
        }
        for falsy in [None, Some(""), Some("0"), Some("false"), Some("no")] {
            assert!(!env_userns(falsy), "{falsy:?}");
        }
    }

    #[test]
    fn the_generated_file_is_a_valid_configuration_for_every_relion_command() {
        let text = config_json(
            Path::new("/usr/bin/apptainer"),
            Path::new("/home/you/neurodesk-compute/images/relion/relion_5.1.1.sif"),
            &Choice {
                cpu_partition: None,
                gpu_partition: "gpu",
                cpu: ProfileSize::default_cpu(),
                gpu: ProfileSize::default_gpu(),
                account: Some("lab"),
                userns: false,
            },
        );
        assert!(!text.contains("\"userns\""));
        let config = SlurmConfig::parse(&text).unwrap();
        assert!(!config.userns);
        for command in CPU_COMMANDS.iter().chain(GPU_COMMANDS.iter()) {
            let profile = config.profiles.resolve(command, None).unwrap();
            assert_eq!(
                profile.gpus > 0,
                GPU_COMMANDS.contains(command),
                "{command}"
            );
            assert_eq!(profile.account.as_deref(), Some("lab"));
            crate::tools::relion::spec::relion_launch(command, profile.cpus, profile.gpus)
                .unwrap_or_else(|error| panic!("{command}: {error}"));
        }
        assert_eq!(
            config.profiles.resolve("import", None).unwrap().partition,
            None
        );
        assert_eq!(
            config
                .profiles
                .resolve("refine3d", None)
                .unwrap()
                .partition
                .as_deref(),
            Some("gpu")
        );
    }
}
