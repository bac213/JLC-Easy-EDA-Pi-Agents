#![forbid(unsafe_code)]

//! Zero-dependency stdin/stdout batch & persistent `--serve` worker CLI for `eda-core`.
//!
//! Supports:
//! 1. Legacy & persistent `PROBLEM ... END` (compact peripheral solver)
//! 2. `PING` -> `PONG\nEND` (health check)
//! 3. `ROUTE3D ... END` (local 2 mil 3D voxel multi-layer materialized router)
//! 4. `QUIT` (clean shutdown)

#[path = "eda_core_cli/frame_bus.rs"]
mod frame_bus;
#[path = "eda_core_cli/frame_layout.rs"]
mod frame_layout;
#[path = "eda_core_cli/frame_route.rs"]
mod frame_route;
#[path = "eda_core_cli/frame_sim_audit.rs"]
mod frame_sim_audit;
#[path = "eda_core_cli/frame_tune.rs"]
mod frame_tune;
#[path = "eda_core_cli/frames.rs"]
mod frames;
#[path = "eda_core_cli/mna_builder.rs"]
mod mna_builder;
#[path = "eda_core_cli/parse.rs"]
mod parse;
#[path = "eda_core_cli/sipi_builder.rs"]
mod sipi_builder;

use eda_core::gnn::SubcircuitGnnEngine;
use frames::ActiveFrame;
use std::io::{self, BufRead, Write};

fn main() {
    // Accept `--version` (prints SemVer build version and exits) or `--serve` (persistent worker).
    for arg in std::env::args().skip(1) {
        if arg == "--version" || arg == "-V" {
            println!("eda-core-cli {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        if arg != "--serve" {
            eprintln!("eda-core-cli: unknown argument: {arg}");
            std::process::exit(2);
        }
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    if !process_stream(stdin.lock(), &mut out) {
        std::process::exit(1);
    }
}

fn process_stream<R: BufRead, W: Write>(reader: R, out: &mut W) -> bool {
    let mut frame = ActiveFrame::None;
    let mut gnn_engine: Option<SubcircuitGnnEngine> = None;

    for raw_line in reader.lines() {
        let line = match raw_line {
            Ok(l) => l,
            Err(e) => {
                let _ = writeln!(out, "ERR io error: {e}\nEND");
                let _ = out.flush();
                return false;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if matches!(frame, ActiveFrame::None) {
            if trimmed == "PING" {
                let _ = writeln!(out, "PONG\nEND");
                let _ = out.flush();
                continue;
            }
            if trimmed == "VERSION" {
                let _ = writeln!(out, "VERSION {}\nEND", env!("CARGO_PKG_VERSION"));
                let _ = out.flush();
                continue;
            }
            if trimmed == "QUIT" {
                let _ = writeln!(out, "BYE\nEND");
                let _ = out.flush();
                break;
            }
        }

        if trimmed == "END" {
            let active = std::mem::replace(&mut frame, ActiveFrame::None);
            if frames::finish_frame(active, out, &mut gnn_engine) {
                let _ = out.flush();
            }
            continue;
        }

        if matches!(frame, ActiveFrame::None) {
            let mut tokens = trimmed.splitn(2, ' ');
            let tag = tokens.next().unwrap_or("");
            let rest = tokens.next().unwrap_or("");
            frame = frames::open_frame(tag, rest);
            continue;
        }

        frames::feed_line(&mut frame, &line, trimmed);
    }
    true
}

#[cfg(test)]
#[path = "eda_core_cli/tests.rs"]
mod tests;
