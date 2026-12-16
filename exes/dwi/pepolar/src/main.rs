// SPDX-License-Identifier: Apache-2.0
//! `pepolar`: see the library documentation and `pepolar --help`.

use dwi_pepolar::cli;

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.iter().any(|a| a == "--help" || a == "-h") {
        println!("{}", cli::USAGE);
        return;
    }
    if let Err(e) = start(&argv) {
        eprintln!("pepolar: {e}");
        std::process::exit(1);
    }
}

fn start(argv: &[String]) -> Result<(), String> {
    let arguments = cli::parse(argv)?;
    if let Some(threads) = arguments.threads {
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build_global()
            .map_err(|e| e.to_string())?;
    }
    let clock = std::time::Instant::now();
    cli::run(arguments, &mut |line| {
        eprintln!("{:7.2} s  {line}", clock.elapsed().as_secs_f64())
    })
}
