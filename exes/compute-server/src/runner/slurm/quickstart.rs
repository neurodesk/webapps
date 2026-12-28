//! `neurodesk-compute cryo-em`: a first `slurm.json` written from `sinfo` and
//! `scontrol`, so a cluster user does not write one by hand. Sizing only lowers
//! the defaults when Slurm clearly reports less; unclear cases keep them.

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
const MIN_NODE_MEMORY_MB: u64 = 1024;

/// Partitions read from `sinfo -h -o "%P %G"`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Partitions {
    /// The cluster's default partition (marked `*`), if any.
    pub default: Option<String>,
    /// The default partition, when it has no GPUs; else the first without GPUs.
    pub cpu: Option<String>,
    /// Partitions with a `gpu` GRES, in `sinfo` order.
    pub gpu: Vec<String>,
}

/// One node read from `scontrol show node -o`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    /// Partitions this node belongs to.
    pub partitions: Vec<String>,
    /// Whether `Gres` includes a `gpu` entry.
    pub has_gpu: bool,
    /// False for down, drained, draining or failing nodes; true for idle/busy.
    pub usable: bool,
    /// Allocatable CPUs (`CPUEfctv`, or `CPUTot` minus specialized CPUs).
    pub cpus: Option<u32>,
    /// Allocatable memory in MiB (`RealMemory - MemSpecLimit`), when configured.
    pub memory_mb: Option<u64>,
}

/// Partition resource limits read from `scontrol show partition -o`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct PartitionLimits {
    /// `MaxMemPerNode` in MiB (`None` if `UNLIMITED` or absent).
    pub max_mem_per_node_mb: Option<u64>,
    /// `MaxCPUsPerNode` (`None` if `UNLIMITED` or absent).
    pub max_cpus_per_node: Option<u32>,
}

fn has_gpu_gres(gres: &str) -> bool {
    gres.split(',').any(|entry| entry.starts_with("gpu"))
}

fn parse_count(token: &str) -> Option<u32> {
    let text = token.trim();
    (!text.eq_ignore_ascii_case("UNLIMITED"))
        .then(|| text.parse().ok())
        .flatten()
}

fn parse_memory_mb(token: &str) -> Option<u64> {
    let text = token.trim();
    if text.is_empty() || text.eq_ignore_ascii_case("UNLIMITED") {
        return None;
    }
    let (digits, factor) = match text.as_bytes().last().map(u8::to_ascii_uppercase) {
        Some(b'M') => (&text[..text.len() - 1], 1),
        Some(b'G') => (&text[..text.len() - 1], 1024),
        Some(b'T') => (&text[..text.len() - 1], 1024 * 1024),
        _ => (text, 1),
    };
    digits.parse::<u64>().ok()?.checked_mul(factor)
}

/// Counts CPUs in a Slurm `CPUSpecList` such as `0,1` or `0-3,8-9`.
fn count_cpu_list(spec: &str) -> Option<u32> {
    let text = spec.trim();
    if text.is_empty() || text == "(null)" || text.eq_ignore_ascii_case("N/A") {
        return None;
    }
    text.split(',').try_fold(0u32, |sum, part| {
        let count = match part.split_once('-') {
            Some((a, b)) => b
                .parse::<u32>()
                .ok()?
                .checked_sub(a.parse::<u32>().ok()?)?
                .checked_add(1)?,
            None => {
                part.parse::<u32>().ok()?;
                1
            }
        };
        sum.checked_add(count)
    })
}

/// Checks `State=` against Slurm 23.11 node states/flags (`slurm_protocol_defs.c`).
/// Keeps idle, busy, cloud, powered-down/power-saving, and planned nodes;
/// excludes down, drained/draining, failing, not responding (`*`), maintenance
/// (`$`), rebooting (`^`/`@`), and error/future/invalid/unknown nodes.
fn node_usable(state: Option<&str>) -> bool {
    state.is_none_or(|state| {
        !state.split('+').any(|flag| {
            if flag.ends_with(['*', '$', '^', '@']) {
                return true;
            }
            let word = flag.trim_end_matches(|c: char| !c.is_ascii_alphanumeric());
            matches!(
                word.to_ascii_uppercase().as_str(),
                "DOWN"
                    | "DRAIN"
                    | "DRAINED"
                    | "DRAINING"
                    | "FAIL"
                    | "FAILING"
                    | "MAINT"
                    | "MAINTENANCE"
                    | "NOT_RESPONDING"
                    | "ERROR"
                    | "FUTURE"
                    | "DYNAMIC_FUTURE"
                    | "UNKNOWN"
                    | "INVALID"
                    | "INVAL"
                    | "INVALID_REG"
                    | "REBOOT"
                    | "REBOOT_REQUESTED"
                    | "REBOOT_ISSUED"
            )
        })
    })
}

/// Parses `sinfo -h -o "%P %G"`: one line per partition and node shape, the
/// default partition marked with `*`, GRES `(null)` when a node has none.
pub fn partitions(sinfo: &str) -> Partitions {
    let mut default = None;
    let mut cpu_only: Vec<String> = Vec::new();
    let mut gpu: Vec<String> = Vec::new();
    for line in sinfo.lines() {
        let mut fields = line.split_whitespace();
        let Some(raw) = fields.next() else { continue };
        let gres = fields.next().unwrap_or("");
        let marked = raw.ends_with('*');
        let name = raw.trim_end_matches('*').to_string();
        if name.is_empty() {
            continue;
        }
        let list = if has_gpu_gres(gres) {
            &mut gpu
        } else {
            &mut cpu_only
        };
        if !list.contains(&name) {
            list.push(name.clone());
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
    Partitions { default, cpu, gpu }
}

/// Parses `scontrol show node -o` (one node per line). Stops at the first
/// free-text field (`Reason=`, `Comment=`, `Extra=`), and keeps the first value
/// of each field so spaces in `OS=` cannot overwrite earlier fields.
pub fn nodes(scontrol: &str) -> Vec<Node> {
    let mut out = Vec::new();
    for line in scontrol.lines() {
        if !line.split_whitespace().any(|t| t.starts_with("NodeName=")) {
            continue;
        }
        let (mut parts, mut has_gpu, mut state) = (None, None, None);
        let (mut cpu_efctv, mut cpu_tot, mut core_spec, mut cpu_spec_list) =
            (None, None, None, None);
        let (mut threads_per_core, mut real_mem, mut mem_spec) = (None, None, None);
        for (key, value) in line.split_whitespace().filter_map(|t| t.split_once('=')) {
            if matches!(key, "Reason" | "Comment" | "Extra") {
                break;
            }
            match key {
                "Partitions" if parts.is_none() => {
                    parts = Some(
                        value
                            .split(',')
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect(),
                    );
                }
                "Gres" if has_gpu.is_none() => has_gpu = Some(has_gpu_gres(value)),
                "State" if state.is_none() => state = Some(value),
                "CPUEfctv" if cpu_efctv.is_none() => {
                    cpu_efctv = parse_count(value).filter(|&c| c > 0);
                }
                "CPUTot" if cpu_tot.is_none() => {
                    cpu_tot = parse_count(value).filter(|&c| c > 0);
                }
                "CoreSpecCount" if core_spec.is_none() => core_spec = parse_count(value),
                "CPUSpecList" if cpu_spec_list.is_none() => cpu_spec_list = count_cpu_list(value),
                "ThreadsPerCore" if threads_per_core.is_none() => {
                    threads_per_core = parse_count(value).filter(|&t| t > 0);
                }
                // RealMemory=1 is Slurm's default when memory is unconfigured.
                "RealMemory" if real_mem.is_none() => {
                    real_mem = Some(parse_memory_mb(value).filter(|&m| m > 1));
                }
                "MemSpecLimit" if mem_spec.is_none() => mem_spec = parse_memory_mb(value),
                _ => {}
            }
        }
        let cpus = cpu_efctv.or_else(|| {
            let reserved = cpu_spec_list
                .or_else(|| core_spec.map(|c| c.saturating_mul(threads_per_core.unwrap_or(1))))
                .unwrap_or(0);
            Some(cpu_tot?.saturating_sub(reserved)).filter(|&c| c > 0)
        });
        let memory_mb = real_mem
            .flatten()
            .map(|m| m.saturating_sub(mem_spec.unwrap_or(0)))
            .filter(|&m| m >= MIN_NODE_MEMORY_MB);
        out.push(Node {
            partitions: parts.unwrap_or_default(),
            has_gpu: has_gpu.unwrap_or(false),
            usable: node_usable(state),
            cpus,
            memory_mb,
        });
    }
    out
}

/// Parses `scontrol show partition -o` for `MaxMemPerNode` and `MaxCPUsPerNode`.
pub fn partition_limits(scontrol: &str) -> BTreeMap<String, PartitionLimits> {
    let mut out: BTreeMap<String, PartitionLimits> = BTreeMap::new();
    let mut current: Option<String> = None;
    for (key, value) in scontrol
        .split_whitespace()
        .filter_map(|t| t.split_once('='))
    {
        if key == "PartitionName" && !value.is_empty() {
            out.entry(value.to_string()).or_default();
            current = Some(value.to_string());
            continue;
        }
        let Some(limits) = current.as_deref().and_then(|name| out.get_mut(name)) else {
            continue;
        };
        match key {
            "MaxMemPerNode" => limits.max_mem_per_node_mb = parse_memory_mb(value),
            "MaxCPUsPerNode" => limits.max_cpus_per_node = parse_count(value),
            _ => {}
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
    /// Set when the GPU partition's largest usable node offers fewer than 3 CPUs.
    pub offered_cpus: Option<u32>,
}

/// Sizes a CPU or GPU profile from the largest usable matching node in `nodes`
/// and any limits in `limits`. Lowers defaults only when Slurm clearly reports
/// less; never fails.
pub fn size_profile(
    found: &Partitions,
    nodes: &[Node],
    limits: &BTreeMap<String, PartitionLimits>,
    partition: Option<&str>,
    gpu: bool,
) -> ProfileSize {
    let target_mem_mb = if gpu {
        DEFAULT_GPU_MEMORY_MB
    } else {
        DEFAULT_CPU_MEMORY_MB
    };
    let min_cpus = if gpu { MIN_GPU_CPUS } else { 1 };
    let part_name = partition.or(found.default.as_deref());
    let part_limits = part_name
        .and_then(|name| limits.get(name))
        .cloned()
        .unwrap_or_default();

    let evaluate = |node: Option<&Node>| -> (u32, u32, u64) {
        let mut raw_cpus = node.and_then(|n| n.cpus).unwrap_or(DEFAULT_CPUS);
        if let Some(max_cpus) = part_limits.max_cpus_per_node.filter(|&c| c > 0) {
            raw_cpus = raw_cpus.min(max_cpus);
        }
        let cpus = raw_cpus.clamp(min_cpus, DEFAULT_CPUS);
        let mut mem_mb = target_mem_mb;
        for cap in [
            node.and_then(|n| n.memory_mb),
            part_limits.max_mem_per_node_mb.filter(|&m| m > 0),
        ]
        .into_iter()
        .flatten()
        {
            mem_mb = mem_mb.min(cap);
        }
        (raw_cpus, cpus, mem_mb)
    };

    let (raw_cpus, cpus, mem_mb) = part_name
        .into_iter()
        .flat_map(|name| {
            nodes.iter().filter(move |n| {
                n.usable && (!gpu || n.has_gpu) && n.partitions.iter().any(|p| p == name)
            })
        })
        .map(|node| evaluate(Some(node)))
        .max_by_key(|&(raw_cpus, cpus, mem_mb)| (raw_cpus >= min_cpus, mem_mb, cpus, raw_cpus))
        .unwrap_or_else(|| evaluate(None));

    ProfileSize {
        cpus,
        memory: if mem_mb >= 1024 {
            format!("{}G", mem_mb / 1024)
        } else {
            format!("{mem_mb}M")
        },
        offered_cpus: (gpu && raw_cpus < MIN_GPU_CPUS).then_some(raw_cpus),
    }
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
    if let Some(offered) = choice.gpu.offered_cpus {
        out.push_str(&format!(
            "Note: partition '{}' reports {offered} CPU(s) per node, while RELION 3D refinement needs at least {MIN_GPU_CPUS} CPUs.\n",
            choice.gpu_partition
        ));
    }
    let other_gpus: Vec<&str> = found
        .gpu
        .iter()
        .map(String::as_str)
        .filter(|name| *name != choice.gpu_partition)
        .collect();
    if !explicit_cpu && found.cpu.is_none() {
        let others = if !explicit_gpu && !other_gpus.is_empty() {
            format!(" (other GPU partitions: {})", other_gpus.join(", "))
        } else {
            String::new()
        };
        out.push_str(&format!(
            "Every partition in sinfo reports GPUs, so CPU steps use the default partition{others}. To choose partitions yourself, edit {}, or rename it as a backup and rerun with --cpu-partition NAME and --gpu-partition NAME.\n",
            config_path.display(),
        ));
    } else if !explicit_gpu && !other_gpus.is_empty() {
        out.push_str(&format!(
            "Other GPU partitions: {}. To use one, edit {}, or rename it as a backup and rerun with --gpu-partition NAME.\n",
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

    fn size(cpus: u32, memory: &str, offered_cpus: Option<u32>) -> ProfileSize {
        ProfileSize {
            cpus,
            memory: memory.into(),
            offered_cpus,
        }
    }

    #[test]
    fn reads_partitions_from_sinfo() {
        let sinfo = "general* (null)\ngpu gpu:a100:4(S:0-1)\ngpu gpu:v100:2\nbigmem (null)\nvolta gpu:2,shard:8\n";
        assert_eq!(
            partitions(sinfo),
            Partitions {
                default: Some("general".into()),
                cpu: Some("general".into()),
                gpu: vec!["gpu".into(), "volta".into()],
            }
        );
        assert_eq!(
            partitions("gpu* gpu:4\nbatch (null)\n").cpu.as_deref(),
            Some("batch")
        );
        assert_eq!(partitions("mixed* (null)\nmixed gpu:1\n").cpu, None);
    }

    #[test]
    fn real_one_node_cluster_uses_first_gpu_partition_and_44g() {
        let found = partitions("cpu* gpu:1\ngpu gpu:1\n");
        let parsed_nodes = nodes(
            "NodeName=n1 Arch=x86_64 CPUEfctv=16 CPUTot=16 Gres=gpu:1 OS=Linux 6.8.0-45-generic #45-Ubuntu SMP RealMemory=45056 MemSpecLimit=0 State=IDLE ThreadsPerCore=2 Partitions=cpu,gpu\n",
        );
        let limits = partition_limits(
            "PartitionName=cpu Default=YES MaxMemPerNode=UNLIMITED MaxCPUsPerNode=UNLIMITED\n\
             PartitionName=gpu Default=NO MaxMemPerNode=UNLIMITED MaxCPUsPerNode=UNLIMITED\n",
        );
        let gpu_part = found.gpu[0].as_str();
        assert_eq!(gpu_part, "cpu");
        let cpu = size_profile(&found, &parsed_nodes, &limits, found.cpu.as_deref(), false);
        let gpu = size_profile(&found, &parsed_nodes, &limits, Some(gpu_part), true);
        assert_eq!(cpu, size(8, "32G", None));
        assert_eq!(gpu, size(8, "44G", None));
        let choice = Choice {
            cpu_partition: found.cpu.as_deref(),
            gpu_partition: gpu_part,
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
        let gpu_prof = parsed.profiles.resolve("refine3d", None).unwrap();
        assert_eq!(gpu_prof.partition.as_deref(), Some("cpu"));
        assert_eq!(gpu_prof.memory.as_deref(), Some("44G"));
        let summary = write_summary(Path::new("/data/slurm.json"), &found, &choice, false, false);
        assert!(summary.contains("CPU steps on the default partition (cpu; 8 CPUs, 32G)"));
        assert!(summary.contains("GPU steps on cpu (1 GPU, 8 CPUs, 44G)"));
        assert!(summary.contains("other GPU partitions: gpu"));
        assert!(summary.contains("rename it as a backup"));
        assert!(summary.contains("--cpu-partition NAME and --gpu-partition NAME"));
    }

    #[test]
    fn sizes_mixed_busy_down_drained_memspec_unconfigured_and_limited_nodes() {
        let found = partitions("general* (null)\ngpu gpu:1\nsmall gpu:1\n");
        let parsed_nodes = nodes(concat!(
            "NodeName=g1 CPUEfctv=2 CPUTot=2 Gres=gpu:1 RealMemory=16384 State=IDLE Partitions=gpu\n",
            "NodeName=g2 CPUEfctv=32 CPUTot=32 Gres=gpu:1 RealMemory=45056 MemSpecLimit=2048 State=ALLOCATED Partitions=gpu\n",
            "NodeName=g3 CPUEfctv=64 CPUTot=64 Gres=gpu:1 RealMemory=262144 State=DOWN Partitions=gpu\n",
            "NodeName=g4 CPUEfctv=64 CPUTot=64 Gres=gpu:1 RealMemory=262144 State=IDLE+DRAIN Partitions=gpu Reason=hw [root]\n",
            "NodeName=g5 CPUEfctv=64 CPUTot=64 Gres=gpu:1 RealMemory=262144 State=MIXED+DRAIN Partitions=gpu\n",
            "NodeName=g6 CPUEfctv=64 CPUTot=64 Gres=gpu:1 RealMemory=262144 State=IDLE+FAILING Partitions=gpu\n",
            "NodeName=c1 CPUTot=8 CoreSpecCount=2 ThreadsPerCore=2 Gres=(null) RealMemory=1 State=MIXED Partitions=general\n",
            "NodeName=s1 CPUTot=4 CPUSpecList=0,1 Gres=gpu:1 RealMemory=32768 State=IDLE Partitions=small\n",
        ));
        let empty = BTreeMap::new();
        assert_eq!(
            size_profile(&found, &parsed_nodes, &empty, Some("gpu"), true),
            size(8, "42G", None)
        );
        let limits = partition_limits("PartitionName=gpu MaxMemPerNode=24576\n");
        assert_eq!(
            size_profile(&found, &parsed_nodes, &limits, Some("gpu"), true),
            size(8, "24G", None)
        );
        let cpu = size_profile(&found, &parsed_nodes, &empty, Some("general"), false);
        assert_eq!(cpu, size(4, "32G", None));
        let small = size_profile(&found, &parsed_nodes, &empty, Some("small"), true);
        assert_eq!(small, size(3, "32G", Some(2)));
        let summary = write_summary(
            Path::new("/data/slurm.json"),
            &found,
            &Choice {
                cpu_partition: Some("general"),
                gpu_partition: "small",
                cpu,
                gpu: small,
                account: None,
                userns: false,
            },
            false,
            false,
        );
        assert!(summary.contains("reports 2 CPU(s) per node"));
    }

    #[test]
    fn max_mem_per_cpu_does_not_lower_memory() {
        let found = partitions("gpu* gpu:1\n");
        let parsed_nodes = nodes(
            "NodeName=n1 CPUEfctv=32 CPUTot=32 Gres=gpu:1 RealMemory=131072 State=IDLE Partitions=gpu\n",
        );
        let limits = partition_limits(
            "PartitionName=gpu MaxMemPerNode=UNLIMITED MaxMemPerCPU=4096 MaxCPUsPerNode=UNLIMITED\n",
        );
        assert_eq!(
            size_profile(&found, &parsed_nodes, &limits, Some("gpu"), true),
            size(8, "64G", None)
        );
    }

    #[test]
    fn excludes_unresponsive_maintenance_and_rebooting_nodes_but_keeps_cloud_power_and_planned() {
        for unusable in [
            "IDLE*",
            "MIXED*",
            "ALLOCATED*",
            "IDLE+NOT_RESPONDING",
            "MAINT",
            "IDLE+MAINTENANCE",
            "IDLE$",
            "MIXED$",
            "DOWN",
            "DOWN*",
            "IDLE+DRAIN",
            "DRAINED",
            "DRAINING",
            "FAIL",
            "FAILING",
            "ERROR",
            "FUTURE",
            "IDLE+DYNAMIC_FUTURE",
            "UNKNOWN",
            "INVAL",
            "IDLE+INVALID_REG",
            "REBOOT",
            "IDLE+REBOOT_REQUESTED",
            "IDLE+REBOOT_ISSUED",
            "IDLE^",
            "IDLE@",
        ] {
            assert!(!node_usable(Some(unusable)), "should exclude {unusable}");
        }
        for usable in [
            "IDLE",
            "MIXED",
            "ALLOCATED",
            "ALLOCATED+",
            "COMPLETING",
            "IDLE+CLOUD",
            "IDLE+POWERED_DOWN",
            "IDLE+CLOUD+POWERED_DOWN",
            "IDLE+POWERING_UP",
            "IDLE+POWERING_DOWN",
            "IDLE+POWER_DOWN",
            "IDLE+PLANNED",
            "IDLE+DYNAMIC_NORM",
            "IDLE~",
            "IDLE#",
            "IDLE%",
            "IDLE!",
            "MIXED-",
        ] {
            assert!(node_usable(Some(usable)), "should keep {usable}");
        }
    }

    #[test]
    fn free_text_and_os_spaces_cannot_corrupt_node_fields() {
        let found = partitions("gpu* gpu:1\n");
        let parsed_nodes = nodes(concat!(
            "NodeName=good CPUEfctv=16 CPUTot=16 Gres=gpu:1 OS=Linux 6.8.0-45-generic #45-Ubuntu SMP CPUEfctv=2 RealMemory=45056 State=IDLE Partitions=gpu Comment=old values RealMemory=4096 CPUEfctv=4\n",
            "NodeName=drained CPUEfctv=64 CPUTot=64 Gres=gpu:1 RealMemory=262144 State=IDLE+DRAIN Partitions=gpu Reason=check State=IDLE after maintenance\n",
            "NodeName=extra CPUEfctv=16 CPUTot=16 Gres=gpu:1 RealMemory=45056 State=IDLE Partitions=gpu Extra=RealMemory=2048 CPUEfctv=1\n",
        ));
        assert!(parsed_nodes[0].usable);
        assert_eq!(parsed_nodes[0].cpus, Some(16));
        assert_eq!(parsed_nodes[0].memory_mb, Some(45056));
        assert!(!parsed_nodes[1].usable);
        assert_eq!(
            size_profile(&found, &parsed_nodes, &BTreeMap::new(), Some("gpu"), true),
            size(8, "44G", None)
        );
    }

    #[test]
    fn scontrol_failure_drained_gpu_and_single_partition_keep_safe_defaults() {
        let two_gpu = partitions("cpu* gpu:1\ngpu gpu:1\n");
        let empty = BTreeMap::new();
        assert_eq!(
            size_profile(&two_gpu, &[], &empty, None, false),
            size(8, "32G", None)
        );
        assert_eq!(
            size_profile(&two_gpu, &[], &empty, Some("gpu"), true),
            size(8, "64G", None)
        );

        let drained_gpu = nodes(
            "NodeName=n1 CPUEfctv=16 Gres=gpu:1 RealMemory=45056 State=IDLE Partitions=cpu\n\
             NodeName=n2 CPUEfctv=16 Gres=gpu:1 RealMemory=45056 State=IDLE+DRAIN Partitions=gpu\n",
        );
        assert_eq!(
            size_profile(&two_gpu, &drained_gpu, &empty, Some("gpu"), true),
            size(8, "64G", None)
        );

        let one = partitions("gpu* gpu:1\n");
        let one_node =
            nodes("NodeName=n1 CPUEfctv=8 Gres=gpu:1 RealMemory=32768 State=IDLE Partitions=gpu\n");
        assert_eq!(
            size_profile(&one, &one_node, &empty, Some("gpu"), true),
            size(8, "32G", None)
        );
    }

    #[test]
    fn env_userns_and_generated_config_work_for_every_relion_command() {
        for truthy in ["1", "true", "TRUE", "True", " 1 "] {
            assert!(env_userns(Some(truthy)), "{truthy}");
        }
        for falsy in [None, Some(""), Some("0"), Some("false"), Some("no")] {
            assert!(!env_userns(falsy), "{falsy:?}");
        }
        let text = config_json(
            Path::new("/usr/bin/apptainer"),
            Path::new("/home/you/neurodesk-compute/images/relion/relion_5.1.1.sif"),
            &Choice {
                cpu_partition: None,
                gpu_partition: "gpu",
                cpu: size(8, "32G", None),
                gpu: size(8, "64G", None),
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
    }
}
