#![forbid(unsafe_code)]

//! Zero-dependency stdin/stdout batch & persistent `--serve` worker CLI for `eda-core`.
//!
//! Supports:
//! 1. Legacy & persistent `PROBLEM ... END` (compact peripheral solver)
//! 2. `PING` -> `PONG\nEND` (health check)
//! 3. `ROUTE3D ... END` (local 2 mil 3D voxel multi-layer materialized router)
//! 4. `QUIT` (clean shutdown)

use eda_core::clearance::{audit_clearance, AuditFixed, AuditPart, ClearanceRequest};
use eda_core::gnn::{
    GnnInferRequest, GnnPairInput, SubcircuitGnnEngine, NODE_FEAT_DIM, PAIR_FEAT_DIM,
};
use eda_core::relaxed::{solve_relaxed, ExitPin, RelaxedPart, RelaxedRequest, Side};
use eda_core::router3d::{
    route_3d_materialized, CoarseMapSpec, Obstacle3D, Pad3D, Route3DRequest, RouteConnection,
    RouteHint3D, SegmentObstacle3D,
};
use eda_core::voxel3d::CoarsePartBox;
use eda_core::{solve_peripherals, BoundsNm, Peripheral, PlacementProblem, PointNm};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

fn parse_i64(tok: Option<&str>, field: &str) -> Result<i64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i64>()
        .map_err(|_| format!("invalid i64 for {field}"))
}

fn parse_i32(tok: Option<&str>, field: &str) -> Result<i32, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i32>()
        .map_err(|_| format!("invalid i32 for {field}"))
}

fn parse_f32(tok: Option<&str>, field: &str) -> Result<f32, String> {
    let v = tok
        .ok_or_else(|| format!("missing {field}"))?
        .parse::<f32>()
        .map_err(|_| format!("invalid f32 for {field}"))?;
    if !v.is_finite() {
        return Err(format!("non-finite f32 for {field}"));
    }
    Ok(v)
}

fn parse_box<'a>(mut it: impl Iterator<Item = &'a str>, label: &str) -> Result<BoundsNm, String> {
    Ok(BoundsNm {
        min_x_nm: parse_i64(it.next(), &format!("{label}.min_x"))?,
        min_y_nm: parse_i64(it.next(), &format!("{label}.min_y"))?,
        max_x_nm: parse_i64(it.next(), &format!("{label}.max_x"))?,
        max_y_nm: parse_i64(it.next(), &format!("{label}.max_y"))?,
    })
}

fn sanitize_field(s: &str) -> String {
    s.replace(['\r', '\n', '\t'], " ")
}

enum ActiveFrame {
    None,
    Problem {
        gap_nm: i64,
        grid_nm: i64,
        max_reach_nm: i64,
        usable: Option<BoundsNm>,
        anchor: Option<BoundsNm>,
        obstacles: Vec<BoundsNm>,
        parts: Vec<Peripheral>,
        parse_err: Option<String>,
    },
    Route3D {
        grid_nm: i64,
        track_width_nm: i64,
        clearance_nm: i64,
        via_hole_nm: i64,
        via_diameter_nm: i64,
        allow_vias: bool,
        layers: Vec<i32>,
        window: Option<BoundsNm>,
        usable: Option<BoundsNm>,
        obstacles: Vec<Obstacle3D>,
        existing_lines: Vec<SegmentObstacle3D>,
        pads: Vec<Pad3D>,
        connections: Vec<RouteConnection>,
        hints: Vec<RouteHint3D>,
        map_cell_nm: Option<i64>,
        map_parts: Vec<CoarsePartBox>,
        parse_err: Option<String>,
    },
    Relaxed {
        gap_nm: i64,
        comfort_gap_nm: i64,
        corridor_buffer_nm: i64,
        grid_nm: i64,
        max_reach_nm: i64,
        iterations: usize,
        usable: Option<BoundsNm>,
        anchor: Option<BoundsNm>,
        obstacles: Vec<BoundsNm>,
        exit_pins: Vec<ExitPin>,
        parts: Vec<RelaxedPart>,
        pairs: Vec<(String, String)>,
        chains: Vec<Vec<String>>,
        parse_err: Option<String>,
    },
    Clearance {
        gap_nm: i64,
        grid_nm: i64,
        usable: Option<BoundsNm>,
        fixed: Vec<AuditFixed>,
        obstacles: Vec<BoundsNm>,
        parts: Vec<AuditPart>,
        parse_err: Option<String>,
    },
    GnnInfer {
        top_k: usize,
        onnx_path: Option<PathBuf>,
        templates_jsonl_path: Option<PathBuf>,
        template_index_path: Option<PathBuf>,
        node_feats: Vec<[f32; NODE_FEAT_DIM]>,
        edges: Vec<(usize, usize, usize)>,
        pairs: Vec<GnnPairInput>,
        parse_err: Option<String>,
    },
}

fn main() {
    // Accept `--serve` explicitly for persistent worker invocations (same streaming loop).
    for arg in std::env::args().skip(1) {
        if arg != "--serve" {
            eprintln!("eda-core-cli: unknown argument: {arg}");
            std::process::exit(2);
        }
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let mut frame = ActiveFrame::None;
    let mut gnn_engine: Option<SubcircuitGnnEngine> = None;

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

        if matches!(frame, ActiveFrame::None) {
            if trimmed == "PING" {
                let _ = writeln!(out, "PONG\nEND");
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
            match std::mem::replace(&mut frame, ActiveFrame::None) {
                ActiveFrame::None => continue,
                ActiveFrame::Problem {
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    usable,
                    anchor,
                    obstacles,
                    parts,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match (usable, anchor) {
                            (Some(u), Some(a)) => {
                                let problem = PlacementProblem {
                                    usable: u,
                                    anchor: a,
                                    obstacles,
                                    parts,
                                    gap_nm,
                                    grid_nm,
                                    max_reach_nm,
                                };
                                solve_peripherals(&problem).map_err(|e| e.message().to_string())
                            }
                            _ => Err("missing USABLE or ANCHOR".to_string()),
                        }
                    };
                    match result {
                        Ok(moves) => {
                            let _ = writeln!(out, "OK {}", moves.len());
                            for m in moves {
                                let _ = writeln!(out, "MOVE {} {} {}", m.dx_nm, m.dy_nm, m.id);
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::Route3D {
                    grid_nm,
                    track_width_nm,
                    clearance_nm,
                    via_hole_nm,
                    via_diameter_nm,
                    allow_vias,
                    layers,
                    window,
                    usable,
                    obstacles,
                    existing_lines,
                    pads,
                    connections,
                    hints,
                    map_cell_nm,
                    map_parts,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match (window, usable) {
                            (Some(win), Some(us)) => route_3d_materialized(&Route3DRequest {
                                window: win,
                                usable: us,
                                grid_nm,
                                layers,
                                track_width_nm,
                                clearance_nm,
                                via_hole_nm,
                                via_diameter_nm,
                                allow_vias,
                                obstacles,
                                existing_lines,
                                pads,
                                connections,
                                hints,
                                map_spec: map_cell_nm.map(|cell_nm| CoarseMapSpec {
                                    cell_nm,
                                    parts: map_parts,
                                }),
                            }),
                            _ => Err("missing WINDOW or USABLE".to_string()),
                        }
                    };
                    match result {
                        Ok(res) => {
                            let _ = writeln!(
                                out,
                                "OK_ROUTE3D {} {} {} {} {}",
                                res.tracks.len(),
                                res.vias.len(),
                                res.unresolved.len(),
                                res.memory_bytes,
                                res.iterations_used
                            );
                            for t in res.tracks {
                                let _ = writeln!(
                                    out,
                                    "TRACK\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                    sanitize_field(&t.conn_id),
                                    sanitize_field(&t.net),
                                    t.layer,
                                    t.width_nm,
                                    t.a.x_nm,
                                    t.a.y_nm,
                                    t.b.x_nm,
                                    t.b.y_nm
                                );
                            }
                            for v in res.vias {
                                let _ = writeln!(
                                    out,
                                    "VIA\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                    sanitize_field(&v.conn_id),
                                    sanitize_field(&v.net),
                                    v.x_nm,
                                    v.y_nm,
                                    v.hole_nm,
                                    v.diameter_nm,
                                    v.from_layer,
                                    v.to_layer
                                );
                            }
                            for u in res.unresolved {
                                let _ = writeln!(
                                    out,
                                    "UNRESOLVED\t{}\t{}\t{}",
                                    sanitize_field(&u.conn_id),
                                    sanitize_field(&u.net),
                                    sanitize_field(&u.reason)
                                );
                            }
                            if let Some(cmap) = res.coarse_map {
                                let _ = writeln!(
                                    out,
                                    "MAP_META\t{}\t{}\t{}\t{}\t{}\t{}",
                                    cmap.origin_x_nm,
                                    cmap.origin_y_nm,
                                    cmap.top_y_nm,
                                    cmap.cell_nm,
                                    cmap.cols,
                                    cmap.rows
                                );
                                for leg in cmap.legend {
                                    let _ = writeln!(
                                        out,
                                        "MAP_LEGEND\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                        leg.symbol,
                                        sanitize_field(&leg.ref_name),
                                        leg.layer,
                                        leg.col0,
                                        leg.row0,
                                        leg.col1,
                                        leg.row1
                                    );
                                }
                                for tl in cmap.trace_legend {
                                    let layers_csv = tl
                                        .layers
                                        .iter()
                                        .map(|l| l.to_string())
                                        .collect::<Vec<_>>()
                                        .join(",");
                                    let _ = writeln!(
                                        out,
                                        "MAP_TRACE\t{}\t{}\t{}\t{}",
                                        tl.symbol,
                                        sanitize_field(&tl.net),
                                        sanitize_field(&tl.source),
                                        layers_csv
                                    );
                                }
                                for vp in cmap.via_pockets {
                                    let _ = writeln!(
                                        out,
                                        "MAP_VIA\t{}\t{}\t{}\t{}",
                                        vp.col, vp.row, vp.x_nm, vp.y_nm
                                    );
                                }
                                for (layer_id, rows) in cmap.layer_grids {
                                    let _ = writeln!(out, "MAP_LAYER\t{}\t{}", layer_id, rows.len());
                                    for row in rows {
                                        let _ = writeln!(out, "MAP_ROW\t{}", row);
                                    }
                                }
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::Relaxed {
                    gap_nm,
                    comfort_gap_nm,
                    corridor_buffer_nm,
                    grid_nm,
                    max_reach_nm,
                    iterations,
                    usable,
                    anchor,
                    obstacles,
                    exit_pins,
                    parts,
                    pairs,
                    chains,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match (usable, anchor) {
                            (Some(u), Some(a)) => solve_relaxed(&RelaxedRequest {
                                usable: u,
                                anchor: a,
                                obstacles,
                                exit_pins,
                                parts,
                                pairs,
                                chains,
                                gap_nm,
                                comfort_gap_nm,
                                corridor_buffer_nm,
                                grid_nm,
                                max_reach_nm,
                                iterations,
                            }),
                            _ => Err("missing USABLE or ANCHOR".to_string()),
                        }
                    };
                    match result {
                        Ok(res) => {
                            let _ = writeln!(
                                out,
                                "OK_RELAXED {} {} {} {} {}",
                                res.moves.len(),
                                res.crossings,
                                res.blocked_exits,
                                res.crowded_pairs,
                                res.total_wire_nm
                            );
                            for m in res.moves {
                                let _ = writeln!(
                                    out,
                                    "RMOVE\t{}\t{}\t{}\t{}",
                                    m.dx_nm,
                                    m.dy_nm,
                                    m.turn,
                                    sanitize_field(&m.id)
                                );
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::Clearance {
                    gap_nm,
                    grid_nm,
                    usable,
                    fixed,
                    obstacles,
                    parts,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match usable {
                            Some(u) => Ok(audit_clearance(&ClearanceRequest {
                                usable: u,
                                gap_nm,
                                grid_nm,
                                fixed,
                                obstacles,
                                parts,
                            })),
                            None => Err("missing USABLE".to_string()),
                        }
                    };
                    match result {
                        Ok(conflicts) => {
                            let _ = writeln!(out, "OK_CLEARANCE {}", conflicts.len());
                            for c in conflicts {
                                let hits = c
                                    .collides_with
                                    .iter()
                                    .map(|s| sanitize_field(s).replace(',', ";"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let slots = c
                                    .nearest_free
                                    .iter()
                                    .map(|o| format!("{}:{}", o.right_mm_x1000, o.up_mm_x1000))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "CONFLICT\t{}\t{}\t{}",
                                    sanitize_field(&c.ref_name),
                                    hits,
                                    slots
                                );
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::GnnInfer {
                    top_k,
                    onnx_path,
                    templates_jsonl_path,
                    template_index_path,
                    node_feats,
                    edges,
                    pairs,
                    parse_err,
                } => {
                    let result = (|| -> Result<eda_core::gnn::GnnInferResult, String> {
                        if let Some(err) = parse_err {
                            return Err(err);
                        }
                        let model_path = onnx_path
                            .ok_or_else(|| "missing GMODEL directive with onnx path".to_string())?;
                        let needs_load = match &gnn_engine {
                            Some(eng) => !eng.matches_paths(
                                &model_path,
                                templates_jsonl_path.as_deref(),
                                template_index_path.as_deref(),
                            ),
                            None => true,
                        };
                        if needs_load {
                            gnn_engine = Some(SubcircuitGnnEngine::load(
                                &model_path,
                                templates_jsonl_path.as_deref(),
                                template_index_path.as_deref(),
                            )?);
                        }
                        let eng = gnn_engine
                            .as_ref()
                            .ok_or_else(|| "GNN engine unavailable".to_string())?;
                        eng.infer(&GnnInferRequest {
                            node_feats,
                            edges,
                            pairs,
                            top_k,
                        })
                    })();
                    match result {
                        Ok(res) => {
                            let _ = writeln!(
                                out,
                                "OK_GNN {} {} {} {} {} {} {} {}",
                                res.role_logits.len(),
                                res.ownership_logits.len(),
                                res.templates.len(),
                                res.elapsed_us,
                                res.model_info.arch,
                                res.model_info.num_relations,
                                res.model_info.pair_feat_dim,
                                res.model_info.prior_dim
                            );
                            for (idx, probs) in res.role_probs.iter().enumerate() {
                                let best = res.role_argmax[idx];
                                let probs_str = probs
                                    .iter()
                                    .map(|p| format!("{p:.6}"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "GROLE\t{}\t{}\t{:.6}\t{}",
                                    idx, best, probs[best], probs_str
                                );
                            }
                            for (idx, (&logit, &prob)) in res
                                .ownership_logits
                                .iter()
                                .zip(res.ownership_probs.iter())
                                .enumerate()
                            {
                                let _ = writeln!(out, "GOWN\t{}\t{:.6}\t{:.6}", idx, logit, prob);
                            }
                            for (idx, prior) in res.placement_priors.iter().enumerate() {
                                let raw_str = prior
                                    .raw
                                    .iter()
                                    .map(|v| format!("{v:.6}"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "GPRIOR\t{}\t{:.4}\t{}\t{:.5},{:.5},{:.5}\t{:.5}\t{:.5}\t{}",
                                    idx,
                                    prior.pred_dist_mm,
                                    prior.orient_argmax,
                                    prior.orient_probs[0],
                                    prior.orient_probs[1],
                                    prior.orient_probs[2],
                                    prior.chain_rank_norm,
                                    prior.same_layer_prob,
                                    raw_str
                                );
                            }
                            for tpl in res.templates {
                                let _ = writeln!(
                                    out,
                                    "GTPL\t{}\t{:.5}\t{:.5}\t{:.5}\t{}",
                                    tpl.rank,
                                    tpl.score,
                                    tpl.emb_cos,
                                    tpl.hist_cos,
                                    sanitize_field(&tpl.raw_json_line)
                                );
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
            }
            continue;
        }

        // Frame openers
        if matches!(frame, ActiveFrame::None) {
            let mut tokens = trimmed.splitn(2, ' ');
            let tag = tokens.next().unwrap_or("");
            let rest = tokens.next().unwrap_or("");
            if tag == "PROBLEM" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let (mut gap_nm, mut grid_nm, mut max_reach_nm) = (0, 0, 0);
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
                frame = ActiveFrame::Problem {
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    usable: None,
                    anchor: None,
                    obstacles: Vec::new(),
                    parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "ROUTE3D" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64, i64, i64, i64, bool, Vec<i32>), String> {
                    let grid_nm = parse_i64(it.next(), "grid_nm")?;
                    let track_width_nm = parse_i64(it.next(), "track_width_nm")?;
                    let clearance_nm = parse_i64(it.next(), "clearance_nm")?;
                    let via_hole_nm = parse_i64(it.next(), "via_hole_nm")?;
                    let via_diameter_nm = parse_i64(it.next(), "via_diameter_nm")?;
                    let allow_vias = parse_i32(it.next(), "allow_vias")? != 0;
                    let layers_csv = it.next().ok_or_else(|| "missing layers".to_string())?;
                    let mut layers = Vec::new();
                    for tok in layers_csv.split(',') {
                        if !tok.is_empty() {
                            layers.push(parse_i32(Some(tok), "layer")?);
                        }
                    }
                    Ok((
                        grid_nm,
                        track_width_nm,
                        clearance_nm,
                        via_hole_nm,
                        via_diameter_nm,
                        allow_vias,
                        layers,
                    ))
                })();
                let (grid_nm, track_width_nm, clearance_nm, via_hole_nm, via_diameter_nm, allow_vias, layers) =
                    match parsed {
                        Ok(v) => v,
                        Err(e) => {
                            parse_err = Some(e);
                            (50_800, 150_000, 150_000, 250_000, 450_000, true, vec![1, 2])
                        }
                    };
                frame = ActiveFrame::Route3D {
                    grid_nm,
                    track_width_nm,
                    clearance_nm,
                    via_hole_nm,
                    via_diameter_nm,
                    allow_vias,
                    layers,
                    window: None,
                    usable: None,
                    obstacles: Vec::new(),
                    existing_lines: Vec::new(),
                    pads: Vec::new(),
                    connections: Vec::new(),
                    hints: Vec::new(),
                    map_cell_nm: None,
                    map_parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "RELAXED" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64, i64, i64, i64, usize), String> {
                    Ok((
                        parse_i64(it.next(), "gap_nm")?,
                        parse_i64(it.next(), "comfort_gap_nm")?,
                        parse_i64(it.next(), "corridor_buffer_nm")?,
                        parse_i64(it.next(), "grid_nm")?,
                        parse_i64(it.next(), "max_reach_nm")?,
                        parse_i64(it.next(), "iterations")?.clamp(200, 6000) as usize,
                    ))
                })();
                let (gap_nm, comfort_gap_nm, corridor_buffer_nm, grid_nm, max_reach_nm, iterations) =
                    match parsed {
                        Ok(v) => v,
                        Err(e) => {
                            parse_err = Some(e);
                            (300_000, 700_000, 650_000, 50_800, 8_000_000, 2400)
                        }
                    };
                frame = ActiveFrame::Relaxed {
                    gap_nm,
                    comfort_gap_nm,
                    corridor_buffer_nm,
                    grid_nm,
                    max_reach_nm,
                    iterations,
                    usable: None,
                    anchor: None,
                    obstacles: Vec::new(),
                    exit_pins: Vec::new(),
                    parts: Vec::new(),
                    pairs: Vec::new(),
                    chains: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "CLEARANCE" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64), String> {
                    Ok((
                        parse_i64(it.next(), "gap_nm")?,
                        parse_i64(it.next(), "grid_nm")?,
                    ))
                })();
                let (gap_nm, grid_nm) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        parse_err = Some(e);
                        (300_000, 50_800)
                    }
                };
                frame = ActiveFrame::Clearance {
                    gap_nm,
                    grid_nm,
                    usable: None,
                    fixed: Vec::new(),
                    obstacles: Vec::new(),
                    parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "GNN_INFER" {
                let top_k = rest
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(5)
                    .min(20);
                frame = ActiveFrame::GnnInfer {
                    top_k,
                    onnx_path: None,
                    templates_jsonl_path: None,
                    template_index_path: None,
                    node_feats: Vec::new(),
                    edges: Vec::new(),
                    pairs: Vec::new(),
                    parse_err: None,
                };
                continue;
            }
            continue;
        }

        // Frame body lines
        match &mut frame {
            ActiveFrame::None => {}
            ActiveFrame::Problem {
                usable,
                anchor,
                obstacles,
                parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                let mut tokens = trimmed.splitn(2, ' ');
                let tag = tokens.next().unwrap_or("");
                let rest = tokens.next().unwrap_or("");
                match tag {
                    "USABLE" => match parse_box(rest.split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
                        Err(e) => *parse_err = Some(e),
                    },
                    "ANCHOR" => match parse_box(rest.split_whitespace(), "ANCHOR") {
                        Ok(b) => *anchor = Some(b),
                        Err(e) => *parse_err = Some(e),
                    },
                    "OBS" => match parse_box(rest.split_whitespace(), "OBS") {
                        Ok(b) => obstacles.push(b),
                        Err(e) => *parse_err = Some(e),
                    },
                    "PART" => {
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
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    _ => *parse_err = Some(format!("unknown directive: {tag}")),
                }
            }
            ActiveFrame::Route3D {
                window,
                usable,
                obstacles,
                existing_lines,
                pads,
                connections,
                hints,
                map_cell_nm,
                map_parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("WINDOW ") {
                    match parse_box(trimmed["WINDOW ".len()..].split_whitespace(), "WINDOW") {
                        Ok(b) => *window = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("USABLE ") {
                    match parse_box(trimmed["USABLE ".len()..].split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else {
                    let cols: Vec<&str> = line.trim_end_matches(['\r', '\n']).split('\t').collect();
                    match cols.first().copied().unwrap_or("") {
                        "OBS3D" => {
                            let parsed = (|| -> Result<Obstacle3D, String> {
                                if cols.len() < 7 {
                                    return Err("OBS3D requires 7 tab columns".to_string());
                                }
                                Ok(Obstacle3D {
                                    layer: parse_i32(Some(cols[1]), "obs.layer")?,
                                    net: cols[2].to_string(),
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[3]), "obs.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[4]), "obs.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[5]), "obs.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[6]), "obs.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(o) => obstacles.push(o),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "LINE3D" => {
                            let parsed = (|| -> Result<SegmentObstacle3D, String> {
                                if cols.len() < 8 {
                                    return Err("LINE3D requires 8 tab columns".to_string());
                                }
                                Ok(SegmentObstacle3D {
                                    layer: parse_i32(Some(cols[1]), "line.layer")?,
                                    net: cols[2].to_string(),
                                    width_nm: parse_i64(Some(cols[3]), "line.width")?,
                                    a: PointNm {
                                        x_nm: parse_i64(Some(cols[4]), "line.ax")?,
                                        y_nm: parse_i64(Some(cols[5]), "line.ay")?,
                                    },
                                    b: PointNm {
                                        x_nm: parse_i64(Some(cols[6]), "line.bx")?,
                                        y_nm: parse_i64(Some(cols[7]), "line.by")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(l) => existing_lines.push(l),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "PAD3D" => {
                            let parsed = (|| -> Result<Pad3D, String> {
                                if cols.len() < 10 {
                                    return Err("PAD3D requires 10 tab columns".to_string());
                                }
                                let layer = parse_i32(Some(cols[3]), "pad.layer")?;
                                if cols.len() > 10 {
                                    hints.push(RouteHint3D::Body {
                                        layer,
                                        bounds: parse_box(cols.iter().skip(10).copied(), "pad.body_gap")?,
                                    });
                                }
                                Ok(Pad3D {
                                    id: cols[1].to_string(),
                                    net: cols[2].to_string(),
                                    layer,
                                    center: PointNm {
                                        x_nm: parse_i64(Some(cols[4]), "pad.cx")?,
                                        y_nm: parse_i64(Some(cols[5]), "pad.cy")?,
                                    },
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[6]), "pad.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[7]), "pad.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[8]), "pad.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[9]), "pad.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(p) => pads.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "CONN3D" => {
                            let parsed = (|| -> Result<RouteConnection, String> {
                                if cols.len() < 18 {
                                    return Err("CONN3D requires 18 tab columns".to_string());
                                }
                                Ok(RouteConnection {
                                    id: cols[1].to_string(),
                                    net: cols[2].to_string(),
                                    from_layer: parse_i32(Some(cols[3]), "conn.from_layer")?,
                                    to_layer: parse_i32(Some(cols[4]), "conn.to_layer")?,
                                    from_pt: PointNm {
                                        x_nm: parse_i64(Some(cols[5]), "conn.fx")?,
                                        y_nm: parse_i64(Some(cols[6]), "conn.fy")?,
                                    },
                                    to_pt: PointNm {
                                        x_nm: parse_i64(Some(cols[7]), "conn.tx")?,
                                        y_nm: parse_i64(Some(cols[8]), "conn.ty")?,
                                    },
                                    from_bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[9]), "conn.fb_minx")?,
                                        min_y_nm: parse_i64(Some(cols[10]), "conn.fb_miny")?,
                                        max_x_nm: parse_i64(Some(cols[11]), "conn.fb_maxx")?,
                                        max_y_nm: parse_i64(Some(cols[12]), "conn.fb_maxy")?,
                                    },
                                    to_bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[13]), "conn.tb_minx")?,
                                        min_y_nm: parse_i64(Some(cols[14]), "conn.tb_miny")?,
                                        max_x_nm: parse_i64(Some(cols[15]), "conn.tb_maxx")?,
                                        max_y_nm: parse_i64(Some(cols[16]), "conn.tb_maxy")?,
                                    },
                                    priority: parse_i32(Some(cols[17]), "conn.priority")?,
                                })
                            })();
                            match parsed {
                                Ok(c) => connections.push(c),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "HINT_CORRIDOR" => {
                            let parsed = (|| -> Result<RouteHint3D, String> {
                                if cols.len() < 7 {
                                    return Err("HINT_CORRIDOR requires 7 tab columns".to_string());
                                }
                                Ok(RouteHint3D::Corridor {
                                    net: cols[1].to_string(),
                                    layer: parse_i32(Some(cols[2]), "hint.layer")?,
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[3]), "hint.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[4]), "hint.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[5]), "hint.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[6]), "hint.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(h) => hints.push(h),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "HINT_VIA" => {
                            let parsed = (|| -> Result<RouteHint3D, String> {
                                if cols.len() < 4 {
                                    return Err("HINT_VIA requires 4 tab columns".to_string());
                                }
                                Ok(RouteHint3D::PreferVia {
                                    net: cols[1].to_string(),
                                    x_nm: parse_i64(Some(cols[2]), "hint.vx")?,
                                    y_nm: parse_i64(Some(cols[3]), "hint.vy")?,
                                })
                            })();
                            match parsed {
                                Ok(h) => hints.push(h),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "HINT_KEEPOUT" => {
                            let parsed = (|| -> Result<RouteHint3D, String> {
                                if cols.len() < 7 {
                                    return Err("HINT_KEEPOUT requires 7 tab columns".to_string());
                                }
                                Ok(RouteHint3D::Keepout {
                                    layer: parse_i32(Some(cols[1]), "keepout.layer")?,
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[2]), "keepout.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[3]), "keepout.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[4]), "keepout.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[5]), "keepout.max_y")?,
                                    },
                                    allow_net: cols[6].to_string(),
                                })
                            })();
                            match parsed {
                                Ok(h) => hints.push(h),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "WITH_MAP" => {
                            match parse_i64(cols.get(1).copied(), "map.cell_nm") {
                                Ok(c) => *map_cell_nm = Some(c),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "MPART" => {
                            let parsed = (|| -> Result<CoarsePartBox, String> {
                                if cols.len() < 8 {
                                    return Err("MPART requires 8 tab columns".to_string());
                                }
                                let sym = cols[1].chars().next().unwrap_or('?');
                                Ok(CoarsePartBox {
                                    symbol: sym,
                                    ref_name: cols[2].to_string(),
                                    layer: parse_i32(Some(cols[3]), "mpart.layer")?,
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[4]), "mpart.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[5]), "mpart.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[6]), "mpart.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[7]), "mpart.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(mp) => map_parts.push(mp),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        other => *parse_err = Some(format!("unknown ROUTE3D directive: {other}")),
                    }
                }
            }
            ActiveFrame::Relaxed {
                usable,
                anchor,
                obstacles,
                exit_pins,
                parts,
                pairs,
                chains,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("USABLE ") {
                    match parse_box(trimmed["USABLE ".len()..].split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("ANCHOR ") {
                    match parse_box(trimmed["ANCHOR ".len()..].split_whitespace(), "ANCHOR") {
                        Ok(b) => *anchor = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("OBS ") {
                    match parse_box(trimmed["OBS ".len()..].split_whitespace(), "OBS") {
                        Ok(b) => obstacles.push(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else {
                    let cols: Vec<&str> = line.trim_end_matches(['\r', '\n']).split('\t').collect();
                    match cols.first().copied().unwrap_or("") {
                        "EXIT" => {
                            let parsed = (|| -> Result<ExitPin, String> {
                                if cols.len() < 4 {
                                    return Err("EXIT requires 4 tab columns".to_string());
                                }
                                let side = match cols[3] {
                                    "0" | "left" => Side::Left,
                                    "1" | "right" => Side::Right,
                                    "2" | "bottom" => Side::Bottom,
                                    _ => Side::Top,
                                };
                                Ok(ExitPin {
                                    x_nm: parse_i64(Some(cols[1]), "exit.x")?,
                                    y_nm: parse_i64(Some(cols[2]), "exit.y")?,
                                    side,
                                })
                            })();
                            match parsed {
                                Ok(e) => exit_pins.push(e),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "RPART" => {
                            let parsed = (|| -> Result<RelaxedPart, String> {
                                if cols.len() < 20 {
                                    return Err("RPART requires 20 tab columns".to_string());
                                }
                                let has_other = parse_i32(Some(cols[13]), "rpart.has_other")? != 0;
                                let other_pin = if has_other {
                                    Some(PointNm {
                                        x_nm: parse_i64(Some(cols[14]), "rpart.ox")?,
                                        y_nm: parse_i64(Some(cols[15]), "rpart.oy")?,
                                    })
                                } else {
                                    None
                                };
                                Ok(RelaxedPart {
                                    id: cols[1].to_string(),
                                    net: cols[2].to_string(),
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[3]), "rpart.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[4]), "rpart.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[5]), "rpart.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[6]), "rpart.max_y")?,
                                    },
                                    cx_nm: parse_i64(Some(cols[7]), "rpart.cx")?,
                                    cy_nm: parse_i64(Some(cols[8]), "rpart.cy")?,
                                    pin: PointNm {
                                        x_nm: parse_i64(Some(cols[9]), "rpart.px")?,
                                        y_nm: parse_i64(Some(cols[10]), "rpart.py")?,
                                    },
                                    target: PointNm {
                                        x_nm: parse_i64(Some(cols[11]), "rpart.tx")?,
                                        y_nm: parse_i64(Some(cols[12]), "rpart.ty")?,
                                    },
                                    other_pin,
                                    can_turn: parse_i32(Some(cols[16]), "rpart.can_turn")? != 0,
                                    can_turn_180: parse_i32(Some(cols[17]), "rpart.can_turn_180")? != 0,
                                    is_cap: parse_i32(Some(cols[18]), "rpart.is_cap")? != 0,
                                    priority: parse_i32(Some(cols[19]), "rpart.priority")?,
                                })
                            })();
                            match parsed {
                                Ok(p) => parts.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "RPAIR" => {
                            if cols.len() < 3 {
                                *parse_err = Some("RPAIR requires 3 tab columns".to_string());
                            } else {
                                pairs.push((cols[1].to_string(), cols[2].to_string()));
                            }
                        }
                        "RCHAIN" => {
                            if cols.len() < 3 {
                                *parse_err = Some("RCHAIN requires at least 3 tab columns".to_string());
                            } else {
                                chains.push(cols[1..].iter().map(|s| s.to_string()).collect());
                            }
                        }
                        other => *parse_err = Some(format!("unknown RELAXED directive: {other}")),
                    }
                }
            }
            ActiveFrame::Clearance {
                usable,
                fixed,
                obstacles,
                parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("USABLE ") {
                    match parse_box(trimmed["USABLE ".len()..].split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("OBS ") {
                    match parse_box(trimmed["OBS ".len()..].split_whitespace(), "OBS") {
                        Ok(b) => obstacles.push(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else {
                    let cols: Vec<&str> = line.trim_end_matches(['\r', '\n']).split('\t').collect();
                    match cols.first().copied().unwrap_or("") {
                        "FIXED" => {
                            let parsed = (|| -> Result<AuditFixed, String> {
                                if cols.len() < 6 {
                                    return Err("FIXED requires 6 tab columns".to_string());
                                }
                                Ok(AuditFixed {
                                    label: cols[1].to_string(),
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[2]), "fixed.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[3]), "fixed.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[4]), "fixed.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[5]), "fixed.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(f) => fixed.push(f),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "APART" => {
                            let parsed = (|| -> Result<AuditPart, String> {
                                if cols.len() < 10 {
                                    return Err("APART requires 10 tab columns".to_string());
                                }
                                Ok(AuditPart {
                                    ref_name: cols[1].to_string(),
                                    envelope: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[2]), "apart.emin_x")?,
                                        min_y_nm: parse_i64(Some(cols[3]), "apart.emin_y")?,
                                        max_x_nm: parse_i64(Some(cols[4]), "apart.emax_x")?,
                                        max_y_nm: parse_i64(Some(cols[5]), "apart.emax_y")?,
                                    },
                                    solid: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[6]), "apart.smin_x")?,
                                        min_y_nm: parse_i64(Some(cols[7]), "apart.smin_y")?,
                                        max_x_nm: parse_i64(Some(cols[8]), "apart.smax_x")?,
                                        max_y_nm: parse_i64(Some(cols[9]), "apart.smax_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(p) => parts.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        other => *parse_err = Some(format!("unknown CLEARANCE directive: {other}")),
                    }
                }
            }
            ActiveFrame::GnnInfer {
                onnx_path,
                templates_jsonl_path,
                template_index_path,
                node_feats,
                edges,
                pairs,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                let cols: Vec<&str> = line.trim_end_matches(['\r', '\n']).split('\t').collect();
                match cols.first().copied().unwrap_or("") {
                    "GMODEL" => {
                        if cols.len() < 2 || cols[1].trim().is_empty() {
                            *parse_err = Some("GMODEL requires onnx path".to_string());
                        } else {
                            *onnx_path = Some(PathBuf::from(cols[1].trim()));
                            *templates_jsonl_path = cols
                                .get(2)
                                .map(|s| s.trim())
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from);
                            *template_index_path = cols
                                .get(3)
                                .map(|s| s.trim())
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from);
                        }
                    }
                    "GNODE" => {
                        if cols.len() < 1 + NODE_FEAT_DIM {
                            *parse_err = Some(format!(
                                "GNODE requires {} float columns",
                                NODE_FEAT_DIM
                            ));
                        } else {
                            let mut row = [0.0f32; NODE_FEAT_DIM];
                            let mut ok = true;
                            for i in 0..NODE_FEAT_DIM {
                                match parse_f32(Some(cols[1 + i]), "gnode") {
                                    Ok(v) => row[i] = v,
                                    Err(e) => {
                                        *parse_err = Some(e);
                                        ok = false;
                                        break;
                                    }
                                }
                            }
                            if ok {
                                node_feats.push(row);
                            }
                        }
                    }
                    "GEDGE" => {
                        let parsed = (|| -> Result<(usize, usize, usize), String> {
                            if cols.len() < 4 {
                                return Err("GEDGE requires 4 tab columns".to_string());
                            }
                            let rel = parse_i32(Some(cols[1]), "gedge.rel")?;
                            let u = parse_i32(Some(cols[2]), "gedge.u")?;
                            let v = parse_i32(Some(cols[3]), "gedge.v")?;
                            if rel < 0 || u < 0 || v < 0 {
                                return Err("GEDGE indices must be non-negative".to_string());
                            }
                            Ok((rel as usize, u as usize, v as usize))
                        })();
                        match parsed {
                            Ok(e) => edges.push(e),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "GPAIR" => {
                        if cols.len() < 4 + PAIR_FEAT_DIM {
                            *parse_err = Some(format!(
                                "GPAIR requires 3 indices + at least {} float columns",
                                PAIR_FEAT_DIM
                            ));
                        } else {
                            let parsed = (|| -> Result<GnnPairInput, String> {
                                let passive_idx = parse_i64(Some(cols[1]), "gpair.p")?;
                                let ic_idx = parse_i64(Some(cols[2]), "gpair.ic")?;
                                let net_idx = parse_i64(Some(cols[3]), "gpair.net")?;
                                let feat_len = cols.len() - 4;
                                let mut feats = Vec::with_capacity(feat_len);
                                for i in 0..feat_len {
                                    feats.push(parse_f32(Some(cols[4 + i]), "gpair.f")?);
                                }
                                Ok(GnnPairInput {
                                    passive_idx,
                                    ic_idx,
                                    net_idx,
                                    feats,
                                })
                            })();
                            match parsed {
                                Ok(p) => pairs.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                    }
                    other => *parse_err = Some(format!("unknown GNN_INFER directive: {other}")),
                }
            }
        }
    }
}
