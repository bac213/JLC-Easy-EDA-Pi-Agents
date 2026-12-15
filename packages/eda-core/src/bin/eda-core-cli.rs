#![forbid(unsafe_code)]

//! Zero-dependency stdin/stdout batch CLI for `eda-core` integer-nanometre
//! peripheral placement solver.
//!
//! Wire format (UTF-8 lines, supports 1..N problems per process invocation):
//!   PROBLEM <gap_nm> <grid_nm> <max_reach_nm>
//!   USABLE <min_x> <min_y> <max_x> <max_y>
//!   ANCHOR <min_x> <min_y> <max_x> <max_y>
//!   OBS <min_x> <min_y> <max_x> <max_y>
//!   PART <min_x> <min_y> <max_x> <max_y> <pin_x> <pin_y> <target_x> <target_y> <id>
//!   END
//!
//! Response per problem:
//!   OK <count>
//!   MOVE <dx_nm> <dy_nm> <id>
//!   END
//! or on validation error:
//!   ERR <message>
//!   END

use eda_core::{solve_peripherals, BoundsNm, Peripheral, PlacementProblem, PointNm};
use std::io::{self, BufRead, Write};

fn parse_i64(tok: Option<&str>, field: &str) -> Result<i64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i64>()
        .map_err(|_| format!("invalid i64 for {field}"))
}

fn parse_box<'a>(mut it: impl Iterator<Item = &'a str>, label: &str) -> Result<BoundsNm, String> {
    Ok(BoundsNm {
        min_x_nm: parse_i64(it.next(), &format!("{label}.min_x"))?,
        min_y_nm: parse_i64(it.next(), &format!("{label}.min_y"))?,
        max_x_nm: parse_i64(it.next(), &format!("{label}.max_x"))?,
        max_y_nm: parse_i64(it.next(), &format!("{label}.max_y"))?,
    })
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    let mut in_problem = false;
    let mut gap_nm: i64 = 0;
    let mut grid_nm: i64 = 0;
    let mut max_reach_nm: i64 = 0;
    let mut usable: Option<BoundsNm> = None;
    let mut anchor: Option<BoundsNm> = None;
    let mut obstacles: Vec<BoundsNm> = Vec::new();
    let mut parts: Vec<Peripheral> = Vec::new();
    let mut parse_err: Option<String> = None;

    for raw_line in stdin.lock().lines() {
        let line = match raw_line {
            Ok(l) => l,
            Err(e) => {
                let _ = writeln!(out, "ERR io error: {e}\nEND");
                let _ = out.flush();
                std::process::exit(1);
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "END" {
            if !in_problem {
                continue;
            }
            let result = if let Some(err) = parse_err.take() {
                Err(err)
            } else {
                match (usable.take(), anchor.take()) {
                    (Some(u), Some(a)) => {
                        let problem = PlacementProblem {
                            usable: u,
                            anchor: a,
                            obstacles: std::mem::take(&mut obstacles),
                            parts: std::mem::take(&mut parts),
                            gap_nm,
                            grid_nm,
                            max_reach_nm,
                        };
                        solve_peripherals(&problem).map_err(|e| e.message().to_string())
                    }
                    _ => Err("missing USABLE or ANCHOR".to_string()),
                }
            };
            in_problem = false;
            obstacles.clear();
            parts.clear();
            match result {
                Ok(moves) => {
                    let _ = writeln!(out, "OK {}", moves.len());
                    for m in moves {
                        let _ = writeln!(out, "MOVE {} {} {}", m.dx_nm, m.dy_nm, m.id);
                    }
                    let _ = writeln!(out, "END");
                }
                Err(msg) => {
                    let clean = msg.replace(['\r', '\n'], " ");
                    let _ = writeln!(out, "ERR {clean}\nEND");
                }
            }
            let _ = out.flush();
            continue;
        }

        let mut tokens = trimmed.splitn(2, ' ');
        let tag = tokens.next().unwrap_or("");
        let rest = tokens.next().unwrap_or("");

        if tag == "PROBLEM" {
            in_problem = true;
            usable = None;
            anchor = None;
            obstacles.clear();
            parts.clear();
            parse_err = None;
            let mut it = rest.split_whitespace();
            match (
                parse_i64(it.next(), "gap_nm"),
                parse_i64(it.next(), "grid_nm"),
                parse_i64(it.next(), "max_reach_nm"),
            ) {
                (Ok(g), Ok(gr), Ok(mr)) => {
                    gap_nm = g;
                    grid_nm = gr;
                    max_reach_nm = mr;
                }
                (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => {
                    parse_err = Some(e);
                }
            }
            continue;
        }

        if !in_problem || parse_err.is_some() {
            continue;
        }

        match tag {
            "USABLE" => match parse_box(rest.split_whitespace(), "USABLE") {
                Ok(b) => usable = Some(b),
                Err(e) => parse_err = Some(e),
            },
            "ANCHOR" => match parse_box(rest.split_whitespace(), "ANCHOR") {
                Ok(b) => anchor = Some(b),
                Err(e) => parse_err = Some(e),
            },
            "OBS" => match parse_box(rest.split_whitespace(), "OBS") {
                Ok(b) => obstacles.push(b),
                Err(e) => parse_err = Some(e),
            },
            "PART" => {
                // 8 integer coordinates followed by raw id (preserving spaces if any)
                let mut fields = rest.splitn(9, ' ');
                let parsed = (|| -> Result<Peripheral, String> {
                    let bounds = BoundsNm {
                        min_x_nm: parse_i64(fields.next(), "part.min_x")?,
                        min_y_nm: parse_i64(fields.next(), "part.min_y")?,
                        max_x_nm: parse_i64(fields.next(), "part.max_x")?,
                        max_y_nm: parse_i64(fields.next(), "part.max_y")?,
                    };
                    let pin = PointNm {
                        x_nm: parse_i64(fields.next(), "part.pin_x")?,
                        y_nm: parse_i64(fields.next(), "part.pin_y")?,
                    };
                    let target = PointNm {
                        x_nm: parse_i64(fields.next(), "part.target_x")?,
                        y_nm: parse_i64(fields.next(), "part.target_y")?,
                    };
                    let id = fields
                        .next()
                        .ok_or_else(|| "missing part.id".to_string())?
                        .trim();
                    if id.is_empty() {
                        return Err("empty part.id".to_string());
                    }
                    Ok(Peripheral {
                        id: id.to_string(),
                        bounds,
                        pin,
                        target,
                    })
                })();
                match parsed {
                    Ok(p) => parts.push(p),
                    Err(e) => parse_err = Some(e),
                }
            }
            _ => {
                parse_err = Some(format!("unknown directive: {tag}"));
            }
        }
    }
}
