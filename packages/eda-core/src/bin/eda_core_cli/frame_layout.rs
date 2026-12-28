use crate::parse::{parse_box, parse_f32, parse_i32, parse_i64, sanitize_field};
use eda_core::clearance::{audit_clearance, AuditFixed, AuditPart, ClearanceRequest};
use eda_core::gnn::{
    GnnInferRequest, GnnPairInput, SubcircuitGnnEngine, NODE_FEAT_DIM, PAIR_FEAT_DIM,
};
use eda_core::pcb_legalize::{
    project_pcb_layout, BoardV2, FixedObstacleV2, LegalizeRequest, LegalizeStatus, LocalPad, PartV2,
};
use eda_core::{BoundsNm, PointNm};
use std::io::Write;
use std::path::PathBuf;

pub(crate) struct ClearanceFrame {
    gap_nm: i64,
    grid_nm: i64,
    usable: Option<BoundsNm>,
    fixed: Vec<AuditFixed>,
    obstacles: Vec<BoundsNm>,
    parts: Vec<AuditPart>,
    parse_err: Option<String>,
}

pub(crate) fn open_clearance(rest: &str) -> ClearanceFrame {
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
    ClearanceFrame {
        gap_nm,
        grid_nm,
        usable: None,
        fixed: Vec::new(),
        obstacles: Vec::new(),
        parts: Vec::new(),
        parse_err,
    }
}

pub(crate) fn feed_clearance(frame: &mut ClearanceFrame, line: &str, trimmed: &str) {
    let ClearanceFrame {
    usable,
    fixed,
    obstacles,
    parts,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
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

pub(crate) fn finish_clearance<W: Write>(frame: ClearanceFrame, out: &mut W) {
    let ClearanceFrame {
    gap_nm,
    grid_nm,
    usable,
    fixed,
    obstacles,
    parts,
    parse_err,
    } = frame;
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
}

pub(crate) struct GnnInferFrame {
    top_k: usize,
    onnx_path: Option<PathBuf>,
    templates_jsonl_path: Option<PathBuf>,
    template_index_path: Option<PathBuf>,
    node_feats: Vec<[f32; NODE_FEAT_DIM]>,
    edges: Vec<(usize, usize, usize)>,
    pairs: Vec<GnnPairInput>,
    parse_err: Option<String>,
}

pub(crate) fn open_gnn_infer(rest: &str) -> GnnInferFrame {
    let top_k = rest
        .split_whitespace()
        .next()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(5)
        .min(20);
    GnnInferFrame {
        top_k,
        onnx_path: None,
        templates_jsonl_path: None,
        template_index_path: None,
        node_feats: Vec::new(),
        edges: Vec::new(),
        pairs: Vec::new(),
        parse_err: None,
    }
}

pub(crate) fn feed_gnn_infer(frame: &mut GnnInferFrame, line: &str) {
    let GnnInferFrame {
    onnx_path,
    templates_jsonl_path,
    template_index_path,
    node_feats,
    edges,
    pairs,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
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

pub(crate) fn finish_gnn_infer<W: Write>(frame: GnnInferFrame, out: &mut W, gnn_engine: &mut Option<SubcircuitGnnEngine>) {
    let GnnInferFrame {
    top_k,
    onnx_path,
    templates_jsonl_path,
    template_index_path,
    node_feats,
    edges,
    pairs,
    parse_err,
    } = frame;
    let result = (|| -> Result<eda_core::gnn::GnnInferResult, String> {
        if let Some(err) = parse_err {
            return Err(err);
        }
        let model_path = onnx_path
            .ok_or_else(|| "missing GMODEL directive with onnx path".to_string())?;
        let needs_load = match gnn_engine.as_ref() {
            Some(eng) => !eng.matches_paths(
                &model_path,
                templates_jsonl_path.as_deref(),
                template_index_path.as_deref(),
            ),
            None => true,
        };
        if needs_load {
            *gnn_engine = Some(SubcircuitGnnEngine::load(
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
}

pub(crate) struct LegalizeFrame {
    edge_clearance_nm: i64,
    part_clearance_nm: i64,
    grid_nm: i64,
    grid_origin: PointNm,
    via_radius_nm: i64,
    via_clearance_nm: i64,
    search_radius_nm: i64,
    max_candidates_per_part: usize,
    max_total_checks: usize,
    usable: Option<BoundsNm>,
    outer_polygon: Vec<PointNm>,
    holes: Vec<Vec<PointNm>>,
    obstacles: Vec<FixedObstacleV2>,
    parts: Vec<PartV2>,
    parse_err: Option<String>,
}

pub(crate) fn open_legalize(rest: &str) -> LegalizeFrame {
    let mut it = rest.split_whitespace();
    let mut parse_err = None;
    let parsed = (|| -> Result<(i64, i64, i64, i64, i64, i64, i64, i64, usize, usize), String> {
        Ok((
            parse_i64(it.next(), "edge_clearance_nm")?.max(0),
            parse_i64(it.next(), "part_clearance_nm")?.max(0),
            parse_i64(it.next(), "grid_nm")?,
            parse_i64(it.next(), "grid_ox_nm")?,
            parse_i64(it.next(), "grid_oy_nm")?,
            parse_i64(it.next(), "via_radius_nm")?,
            parse_i64(it.next(), "via_clearance_nm")?,
            parse_i64(it.next(), "search_radius_nm")?,
            parse_i64(it.next(), "max_cands")?.clamp(16, 4096) as usize,
            parse_i64(it.next(), "max_checks")?.clamp(256, 200_000) as usize,
        ))
    })();
    let (
        edge_clearance_nm,
        part_clearance_nm,
        grid_nm,
        grid_ox_nm,
        grid_oy_nm,
        via_radius_nm,
        via_clearance_nm,
        search_radius_nm,
        max_candidates_per_part,
        max_total_checks,
    ) = match parsed {
        Ok(v) => v,
        Err(e) => {
            parse_err = Some(e);
            (500_000, 300_000, 50_800, 0, 0, 225_000, 150_000, 6_000_000, 512, 40_000)
        }
    };
    LegalizeFrame {
        edge_clearance_nm,
        part_clearance_nm,
        grid_nm,
        grid_origin: PointNm {
            x_nm: grid_ox_nm,
            y_nm: grid_oy_nm,
        },
        via_radius_nm,
        via_clearance_nm,
        search_radius_nm,
        max_candidates_per_part,
        max_total_checks,
        usable: None,
        outer_polygon: Vec::new(),
        holes: Vec::new(),
        obstacles: Vec::new(),
        parts: Vec::new(),
        parse_err,
    }
}

pub(crate) fn feed_legalize(frame: &mut LegalizeFrame, trimmed: &str) {
    let LegalizeFrame {
    usable,
    outer_polygon,
    holes,
    obstacles,
    parts,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
    }
    if trimmed.starts_with("USABLE ") {
        match parse_box(trimmed[7..].split_whitespace(), "USABLE") {
            Ok(b) => *usable = Some(b),
            Err(e) => *parse_err = Some(e),
        }
    } else if trimmed.starts_with("BPOLY\t") || trimmed.starts_with("BHOLE\t") {
        const MAX_POLY_VERTS: usize = 2048;
        const MAX_POLY_HOLES: usize = 128;
        const MAX_ABS_COORD_NM: i64 = 1_000_000_000_000_000;
        let is_hole = trimmed.starts_with("BHOLE\t");
        let cols: Vec<&str> = trimmed.split('\t').skip(1).collect();
        if cols.len() < 6 || cols.len() % 2 != 0 {
            *parse_err = Some("BPOLY/BHOLE requires >= 3 coordinate pairs".to_string());
        } else if cols.len() / 2 > MAX_POLY_VERTS {
            *parse_err = Some(format!(
                "BPOLY/BHOLE vertex count {} exceeds limit {}",
                cols.len() / 2,
                MAX_POLY_VERTS
            ));
        } else if !is_hole && !outer_polygon.is_empty() {
            *parse_err = Some("duplicate BPOLY directive in LEGALIZE frame".to_string());
        } else if is_hole && holes.len() >= MAX_POLY_HOLES {
            *parse_err = Some(format!("BHOLE count exceeds limit {}", MAX_POLY_HOLES));
        } else {
            let mut pts: Vec<PointNm> = Vec::with_capacity(cols.len() / 2);
            let mut bad = None;
            for pair in cols.chunks(2) {
                match (parse_i64(Some(pair[0]), "poly.x"), parse_i64(Some(pair[1]), "poly.y")) {
                    (Ok(x_nm), Ok(y_nm)) => {
                        if x_nm.abs() > MAX_ABS_COORD_NM || y_nm.abs() > MAX_ABS_COORD_NM {
                            bad = Some(format!(
                                "BPOLY/BHOLE coordinate ({}, {}) exceeds safe range",
                                x_nm, y_nm
                            ));
                            break;
                        }
                        pts.push(PointNm { x_nm, y_nm });
                    }
                    (Err(e), _) | (_, Err(e)) => {
                        bad = Some(e);
                        break;
                    }
                }
            }
            if let Some(e) = bad {
                *parse_err = Some(e);
            } else if is_hole {
                holes.push(pts);
            } else {
                *outer_polygon = pts;
            }
        }
    } else if trimmed.starts_with("LOBS\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<FixedObstacleV2, String> {
            if cols.len() < 8 {
                return Err("LOBS requires 8 tab columns".to_string());
            }
            Ok(FixedObstacleV2 {
                id: cols[1].to_string(),
                bounds: BoundsNm {
                    min_x_nm: parse_i64(Some(cols[2]), "obs.min_x")?,
                    min_y_nm: parse_i64(Some(cols[3]), "obs.min_y")?,
                    max_x_nm: parse_i64(Some(cols[4]), "obs.max_x")?,
                    max_y_nm: parse_i64(Some(cols[5]), "obs.max_y")?,
                },
                layer_mask: parse_i32(Some(cols[6]), "obs.layer_mask")?.clamp(0, 255) as u8,
                blocks_via: parse_i32(Some(cols[7]), "obs.blocks_via")? != 0,
            })
        })();
        match parsed {
            Ok(o) => obstacles.push(o),
            Err(e) => *parse_err = Some(e),
        }
    } else if trimmed.starts_with("LPART\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<PartV2, String> {
            if cols.len() < 18 {
                return Err("LPART requires 18 tab columns".to_string());
            }
            let tpad = if cols[13].is_empty() || cols[13] == "-" {
                None
            } else {
                Some(cols[13].to_string())
            };
            let tpt = if cols[14].is_empty()
                || cols[14] == "-"
                || cols[15].is_empty()
                || cols[15] == "-"
            {
                None
            } else {
                Some(PointNm {
                    x_nm: parse_i64(Some(cols[14]), "part.target_ax")?,
                    y_nm: parse_i64(Some(cols[15]), "part.target_ay")?,
                })
            };
            let max_reach = if cols[17].is_empty() || cols[17] == "-" {
                None
            } else {
                Some(parse_i64(Some(cols[17]), "part.max_reach")?)
            };
            Ok(PartV2 {
                id: cols[1].to_string(),
                proposed_origin: PointNm {
                    x_nm: parse_i64(Some(cols[2]), "part.ox")?,
                    y_nm: parse_i64(Some(cols[3]), "part.oy")?,
                },
                proposed_pose: parse_i32(Some(cols[4]), "part.pose")?.clamp(0, 7) as u8,
                legal_pose_mask: parse_i32(Some(cols[5]), "part.mask")?.clamp(0, 255) as u8,
                locked: parse_i32(Some(cols[6]), "part.locked")? != 0,
                is_through_hole: parse_i32(Some(cols[7]), "part.th")? != 0,
                local_courtyard: BoundsNm {
                    min_x_nm: parse_i64(Some(cols[8]), "part.lc_min_x")?,
                    min_y_nm: parse_i64(Some(cols[9]), "part.lc_min_y")?,
                    max_x_nm: parse_i64(Some(cols[10]), "part.lc_max_x")?,
                    max_y_nm: parse_i64(Some(cols[11]), "part.lc_max_y")?,
                },
                pads: Vec::new(),
                target_pad_id: tpad,
                target_anchor_pt: tpt,
                target_anchor_layer: parse_i32(Some(cols[16]), "part.target_layer")?.clamp(0, 255) as u8,
                max_target_reach_nm: max_reach,
                allow_bottom_flip: parse_i32(Some(cols[12]), "part.allow_bot")? != 0,
            })
        })();
        match parsed {
            Ok(p) => parts.push(p),
            Err(e) => *parse_err = Some(e),
        }
    } else if trimmed.starts_with("LPAD\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<(String, LocalPad), String> {
            if cols.len() < 7 {
                return Err("LPAD requires 7 tab columns".to_string());
            }
            Ok((
                cols[1].to_string(),
                LocalPad {
                    pad_id: cols[2].to_string(),
                    net: cols[3].to_string(),
                    offset: PointNm {
                        x_nm: parse_i64(Some(cols[4]), "pad.off_x")?,
                        y_nm: parse_i64(Some(cols[5]), "pad.off_y")?,
                    },
                    is_through_hole: parse_i32(Some(cols[6]), "pad.th")? != 0,
                },
            ))
        })();
        match parsed {
            Ok((part_id, pad)) => {
                if let Some(p) = parts.iter_mut().rev().find(|p| p.id == part_id) {
                    p.pads.push(pad);
                }
            }
            Err(e) => *parse_err = Some(e),
        }
    } else {
        *parse_err = Some(format!("unknown LEGALIZE directive: {trimmed}"));
    }
}

pub(crate) fn finish_legalize<W: Write>(frame: LegalizeFrame, out: &mut W) {
    let LegalizeFrame {
    edge_clearance_nm,
    part_clearance_nm,
    grid_nm,
    grid_origin,
    via_radius_nm,
    via_clearance_nm,
    search_radius_nm,
    max_candidates_per_part,
    max_total_checks,
    usable,
    outer_polygon,
    holes,
    obstacles,
    parts,
    parse_err,
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else if let Some(u) = usable {
        let req = LegalizeRequest {
            board: BoardV2 {
                outer_polygon,
                holes,
                usable_rect: u,
                edge_clearance_nm,
                part_clearance_nm,
                via_radius_nm,
                via_clearance_nm,
                grid_origin,
                grid_nm,
            },
            obstacles,
            parts,
            flow_chains: Vec::new(),
            diff_pairs: Vec::new(),
            search_radius_nm,
            max_candidates_per_part,
            max_total_checks,
        };
        Ok(project_pcb_layout(&req))
    } else {
        Err("LEGALIZE missing USABLE".to_string())
    };
    match result {
        Ok(r) => {
            let st = match &r.status {
                LegalizeStatus::Feasible => "feasible",
                LegalizeStatus::NoLegalPlacement => "no_legal",
                LegalizeStatus::BudgetExceeded => "budget_exceeded",
                LegalizeStatus::Unsupported(_) => "unsupported",
            };
            let _ = writeln!(
                out,
                "OK_LEGALIZE {} {} {} {}",
                st,
                r.checks_used,
                r.placements.len(),
                r.violations.len()
            );
            for pl in r.placements {
                let (vx, vy) = match pl.via_witness {
                    Some(pt) => (pt.x_nm.to_string(), pt.y_nm.to_string()),
                    None => (String::new(), String::new()),
                };
                let _ = writeln!(
                    out,
                    "LPOSE\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    sanitize_field(&pl.id),
                    pl.origin.x_nm,
                    pl.origin.y_nm,
                    pl.pose,
                    pl.world_courtyard.min_x_nm,
                    pl.world_courtyard.min_y_nm,
                    pl.world_courtyard.max_x_nm,
                    pl.world_courtyard.max_y_nm,
                    pl.layer_mask,
                    vx,
                    vy
                );
            }
            for v in r.violations {
                let _ = writeln!(out, "LVIOL\t{}", sanitize_field(&v));
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}
