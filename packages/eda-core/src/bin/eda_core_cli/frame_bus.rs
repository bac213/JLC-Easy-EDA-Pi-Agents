use crate::parse::{parse_i32, parse_i64, parse_u64, sanitize_field};
use eda_core::bus_plan::{
    diagnose_bus_window, plan_bus_layers_and_vias, AxisQ30, BusFrameSpec, BusLane, BusPlanLane,
    BusPlanRequest, CrossingWindowNm, LayerTransitionRule,
};
use eda_core::router3d::{bus_plan_default_route_hints, RouteHint3D};
use eda_core::{BoundsNm, PointNm};
use std::io::Write;

pub(crate) struct BusDiagFrame {
    layers: Vec<i32>,
    lanes: Vec<BusLane>,
    parse_err: Option<String>,
}

pub(crate) fn open_bus_diag(rest: &str) -> BusDiagFrame {
    let mut parse_err = None;
    let mut layers = Vec::new();
    for tok in rest.trim().split(',') {
        if !tok.is_empty() {
            match parse_i32(Some(tok), "bus.layer") {
                Ok(l) => layers.push(l),
                Err(e) => {
                    parse_err = Some(e);
                    break;
                }
            }
        }
    }
    BusDiagFrame {
        layers,
        lanes: Vec::new(),
        parse_err,
    }
}

pub(crate) fn feed_bus_diag(frame: &mut BusDiagFrame, trimmed: &str) {
    let BusDiagFrame { lanes, parse_err, .. } = frame;
    if parse_err.is_some() {
        return;
    }
    if trimmed.starts_with("LANE\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<BusLane, String> {
            if cols.len() < 10 {
                return Err("LANE requires 10 tab columns".to_string());
            }
            let sr = parse_i64(Some(cols[3]), "start_rank")?;
            let er = parse_i64(Some(cols[4]), "end_rank")?;
            if sr < 0 || er < 0 {
                return Err("rank must be non-negative".to_string());
            }
            Ok(BusLane {
                id: cols[1].to_string(),
                net: cols[2].to_string(),
                start_rank: sr as usize,
                end_rank: er as usize,
                start_layer: parse_i32(Some(cols[5]), "start_layer")?,
                end_layer: parse_i32(Some(cols[6]), "end_layer")?,
                is_diff_pair: parse_i32(Some(cols[7]), "is_diff")? != 0,
                start_polarity_cw: parse_i32(Some(cols[8]), "start_cw")? != 0,
                end_polarity_cw: parse_i32(Some(cols[9]), "end_cw")? != 0,
            })
        })();
        match parsed {
            Ok(l) => lanes.push(l),
            Err(e) => *parse_err = Some(e),
        }
    } else {
        *parse_err = Some(format!("unknown BUS_DIAG directive: {trimmed}"));
    }
}

pub(crate) fn finish_bus_diag<W: Write>(frame: BusDiagFrame, out: &mut W) {
    let BusDiagFrame {
    layers,
    lanes,
    parse_err,
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else {
        diagnose_bus_window(&lanes, &layers).map_err(|e| format!("{e:?}"))
    };
    match result {
        Ok(d) => {
            let lb = d.two_layer_same_side_via_lower_bound.map(|v| v as i64).unwrap_or(-1);
            let _ = writeln!(
                out,
                "OK_BUS_DIAG {} {} {} {} {} {} {} {} {}",
                d.lane_count,
                d.inversions.len(),
                d.mandatory_precedences.len(),
                d.lis_length,
                if d.all_same_side { 1 } else { 0 },
                lb,
                d.polarity_swap_required.len(),
                d.planar_backbone_lanes.len(),
                d.disjunctive_triples.len()
            );
            for inv in d.inversions {
                let _ = writeln!(out, "INV {} {}", inv.i, inv.j);
            }
            for pr in d.mandatory_precedences {
                let _ = writeln!(
                    out,
                    "PREC {} {} {} {}",
                    pr.earlier.i, pr.earlier.j, pr.later.i, pr.later.j
                );
            }
            for dj in d.disjunctive_triples {
                let _ = writeln!(
                    out,
                    "DISJ {} {} {} {} {} {}",
                    dj.middle.i, dj.middle.j, dj.outer_a.i, dj.outer_a.j, dj.outer_b.i, dj.outer_b.j
                );
            }
            for lid in d.polarity_swap_required {
                let _ = writeln!(out, "POL_SWAP\t{}", sanitize_field(&lid));
            }
            for lid in d.planar_backbone_lanes {
                let _ = writeln!(out, "PLANAR\t{}", sanitize_field(&lid));
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}

pub(crate) struct BusPlanFrame {
    grid_nm: i64,
    router_grid_nm: i64,
    pitch_nm: i64,
    lane_width_nm: i64,
    clearance_nm: i64,
    via_diameter_nm: i64,
    via_hole_nm: i64,
    via_gap_nm: i64,
    same_lane_via_gap_nm: i64,
    max_crossing_states: usize,
    max_layer_states: usize,
    max_backbones: usize,
    available_layers: Vec<i32>,
    frame: Option<BusFrameSpec>,
    lanes: Vec<BusPlanLane>,
    crossing_windows: Vec<CrossingWindowNm>,
    fixed_keepouts: Vec<(i32, BoundsNm)>,
    via_keepout: Vec<BoundsNm>,
    max_changes_per_lane: usize,
    global_allowed_layer_mask: u64,
    parse_err: Option<String>,
}

pub(crate) fn open_bus_plan(rest: &str) -> BusPlanFrame {
    let mut it = rest.split_whitespace();
    let mut parse_err = None;
    let parsed = (|| -> Result<(i64, i64, i64, i64, i64, i64, i64, usize, usize, usize, i64, i64), String> {
        let _ver = parse_i32(it.next(), "version")?;
        let grid_nm = parse_i64(it.next(), "grid_nm")?;
        let pitch_nm = parse_i64(it.next(), "pitch_nm")?;
        let lane_width_nm = parse_i64(it.next(), "lane_width_nm")?;
        let clearance_nm = parse_i64(it.next(), "clearance_nm")?;
        let via_diameter_nm = parse_i64(it.next(), "via_diameter_nm")?;
        let via_hole_nm = parse_i64(it.next(), "via_hole_nm")?;
        let via_gap_nm = parse_i64(it.next(), "via_gap_nm")?;
        let max_c = parse_i64(it.next(), "max_crossing_states")?.clamp(1, 500_000) as usize;
        let max_l = parse_i64(it.next(), "max_layer_states")?.clamp(1, 500_000) as usize;
        let max_b = parse_i64(it.next(), "max_backbones")?.clamp(1, 1024) as usize;
        let router_grid_nm = match it.next() {
            Some(tok) => parse_i64(Some(tok), "router_grid_nm")?,
            None => 25_000,
        };
        let same_lane_via_gap_nm = match it.next() {
            Some(tok) => parse_i64(Some(tok), "same_lane_via_gap_nm")?,
            None => 650_000,
        };
        Ok((
            grid_nm,
            pitch_nm,
            lane_width_nm,
            clearance_nm,
            via_diameter_nm,
            via_hole_nm,
            via_gap_nm,
            max_c,
            max_l,
            max_b,
            router_grid_nm,
            same_lane_via_gap_nm,
        ))
    })();
    let (
        grid_nm,
        pitch_nm,
        lane_width_nm,
        clearance_nm,
        via_diameter_nm,
        via_hole_nm,
        via_gap_nm,
        max_crossing_states,
        max_layer_states,
        max_backbones,
        router_grid_nm,
        same_lane_via_gap_nm,
    ) = match parsed {
        Ok(v) => v,
        Err(e) => {
            parse_err = Some(e);
            (50_400, 252_000, 127_000, 105_000, 250_000, 150_000, 380_000, 10_000, 50_000, 16, 25_000, 650_000)
        }
    };
    BusPlanFrame {
        grid_nm,
        router_grid_nm,
        pitch_nm,
        lane_width_nm,
        clearance_nm,
        via_diameter_nm,
        via_hole_nm,
        via_gap_nm,
        same_lane_via_gap_nm,
        max_crossing_states,
        max_layer_states,
        max_backbones,
        available_layers: Vec::new(),
        frame: None,
        lanes: Vec::new(),
        crossing_windows: Vec::new(),
        fixed_keepouts: Vec::new(),
        via_keepout: Vec::new(),
        max_changes_per_lane: 3,
        global_allowed_layer_mask: 0,
        parse_err,
    }
}

pub(crate) fn feed_bus_plan(frame: &mut BusPlanFrame, trimmed: &str) {
    let BusPlanFrame {
    grid_nm,
    router_grid_nm,
    pitch_nm,
    lane_width_nm,
    clearance_nm,
    via_diameter_nm,
    via_hole_nm,
    via_gap_nm,
    same_lane_via_gap_nm,
    available_layers,
    frame: bus_frame,
    lanes,
    crossing_windows,
    fixed_keepouts,
    via_keepout,
    max_changes_per_lane,
    global_allowed_layer_mask,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
    }
    let cols: Vec<&str> = trimmed.split('\t').collect();
    match cols[0] {
        "LAYERS" => {
            if cols.len() < 2 {
                *parse_err = Some("LAYERS requires 2 tab columns".to_string());
            } else {
                available_layers.clear();
                for tok in cols[1].split(',') {
                    if !tok.is_empty() {
                        match parse_i32(Some(tok), "layers.id") {
                            Ok(l) => available_layers.push(l),
                            Err(e) => {
                                *parse_err = Some(e);
                                break;
                            }
                        }
                    }
                }
            }
        }
        "FRAME" => {
            let parsed = (|| -> Result<BusFrameSpec, String> {
                if cols.len() < 12 {
                    return Err("FRAME requires 12 tab columns".to_string());
                }
                Ok(BusFrameSpec {
                    origin: PointNm {
                        x_nm: parse_i64(Some(cols[1]), "frame.ox")?,
                        y_nm: parse_i64(Some(cols[2]), "frame.oy")?,
                    },
                    axis: AxisQ30 {
                        dir_x_q30: parse_i64(Some(cols[3]), "frame.dx")?,
                        dir_y_q30: parse_i64(Some(cols[4]), "frame.dy")?,
                        normal_x_q30: parse_i64(Some(cols[5]), "frame.nx")?,
                        normal_y_q30: parse_i64(Some(cols[6]), "frame.ny")?,
                    },
                    u_min_nm: parse_i64(Some(cols[7]), "frame.u_min")?,
                    u_max_nm: parse_i64(Some(cols[8]), "frame.u_max")?,
                    grid_nm: *grid_nm,
                    router_grid_nm: *router_grid_nm,
                    lane_pitch_nm: *pitch_nm,
                    lane_width_nm: *lane_width_nm,
                    clearance_nm: *clearance_nm,
                    pair_pitch_nm: parse_i64(Some(cols[11]), "frame.pair_pitch")?,
                    via_diameter_nm: *via_diameter_nm,
                    via_hole_nm: *via_hole_nm,
                    via_center_gap_nm: *via_gap_nm,
                    same_lane_via_gap_nm: *same_lane_via_gap_nm,
                    source_escape_band_nm: parse_i64(Some(cols[9]), "frame.src_band")?,
                    destination_end_margin_nm: parse_i64(Some(cols[10]), "frame.dst_margin")?,
                })
            })();
            match parsed {
                Ok(f) => *bus_frame = Some(f),
                Err(e) => *parse_err = Some(e),
            }
        }
        "LANE" => {
            let parsed = (|| -> Result<BusPlanLane, String> {
                if cols.len() < 10 {
                    return Err("LANE requires 10..11 tab columns".to_string());
                }
                let sr = parse_i64(Some(cols[3]), "lane.start_rank")?;
                let er = parse_i64(Some(cols[4]), "lane.end_rank")?;
                if sr < 0 || er < 0 {
                    return Err("lane rank must be non-negative".to_string());
                }
                let mask = if cols.len() >= 11 && !cols[10].is_empty() {
                    parse_u64(Some(cols[10]), "lane.allowed_mask")?
                } else {
                    0
                };
                Ok(BusPlanLane {
                    base: BusLane {
                        id: cols[1].to_string(),
                        net: cols[2].to_string(),
                        start_rank: sr as usize,
                        end_rank: er as usize,
                        start_layer: parse_i32(Some(cols[5]), "lane.start_layer")?,
                        end_layer: parse_i32(Some(cols[6]), "lane.end_layer")?,
                        is_diff_pair: parse_i32(Some(cols[7]), "lane.is_diff")? != 0,
                        start_polarity_cw: parse_i32(Some(cols[8]), "lane.start_cw")? != 0,
                        end_polarity_cw: parse_i32(Some(cols[9]), "lane.end_cw")? != 0,
                    },
                    allowed_layer_mask: mask,
                })
            })();
            match parsed {
                Ok(l) => lanes.push(l),
                Err(e) => *parse_err = Some(e),
            }
        }
        "WINDOW" => {
            let parsed = (|| -> Result<CrossingWindowNm, String> {
                if cols.len() < 5 {
                    return Err("WINDOW requires 5 tab columns".to_string());
                }
                let i = parse_i64(Some(cols[1]), "win.i")?;
                let j = parse_i64(Some(cols[2]), "win.j")?;
                if i < 0 || j < 0 {
                    return Err("WINDOW indices must be non-negative".to_string());
                }
                Ok(CrossingWindowNm {
                    i: i as usize,
                    j: j as usize,
                    u_lo_nm: parse_i64(Some(cols[3]), "win.u_lo")?,
                    u_hi_nm: parse_i64(Some(cols[4]), "win.u_hi")?,
                })
            })();
            match parsed {
                Ok(w) => crossing_windows.push(w),
                Err(e) => *parse_err = Some(e),
            }
        }
        "KEEP" => {
            let parsed = (|| -> Result<(i32, BoundsNm), String> {
                if cols.len() < 6 {
                    return Err("KEEP requires 6 tab columns".to_string());
                }
                Ok((
                    parse_i32(Some(cols[1]), "keep.layer")?,
                    BoundsNm {
                        min_x_nm: parse_i64(Some(cols[2]), "keep.min_x")?,
                        min_y_nm: parse_i64(Some(cols[3]), "keep.min_y")?,
                        max_x_nm: parse_i64(Some(cols[4]), "keep.max_x")?,
                        max_y_nm: parse_i64(Some(cols[5]), "keep.max_y")?,
                    },
                ))
            })();
            match parsed {
                Ok(k) => fixed_keepouts.push(k),
                Err(e) => *parse_err = Some(e),
            }
        }
        "VIA_KEEP" => {
            let parsed = (|| -> Result<BoundsNm, String> {
                if cols.len() < 5 {
                    return Err("VIA_KEEP requires 5 tab columns".to_string());
                }
                Ok(BoundsNm {
                    min_x_nm: parse_i64(Some(cols[1]), "via_keep.min_x")?,
                    min_y_nm: parse_i64(Some(cols[2]), "via_keep.min_y")?,
                    max_x_nm: parse_i64(Some(cols[3]), "via_keep.max_x")?,
                    max_y_nm: parse_i64(Some(cols[4]), "via_keep.max_y")?,
                })
            })();
            match parsed {
                Ok(b) => via_keepout.push(b),
                Err(e) => *parse_err = Some(e),
            }
        }
        "VIA_RULE" => {
            let parsed = (|| -> Result<(usize, u64), String> {
                if cols.len() < 3 {
                    return Err("VIA_RULE requires 3 tab columns".to_string());
                }
                let mc = parse_i64(Some(cols[1]), "via_rule.max_changes")?;
                if mc < 0 {
                    return Err("max_changes must be non-negative".to_string());
                }
                Ok((mc as usize, parse_u64(Some(cols[2]), "via_rule.mask")?))
            })();
            match parsed {
                Ok((mc, mask)) => {
                    *max_changes_per_lane = mc;
                    *global_allowed_layer_mask = mask;
                }
                Err(e) => *parse_err = Some(e),
            }
        }
        other => *parse_err = Some(format!("unknown BUS_PLAN directive: {other}")),
    }
}

pub(crate) fn finish_bus_plan<W: Write>(frame: BusPlanFrame, out: &mut W) {
    let BusPlanFrame {
    available_layers,
    frame: bus_frame,
    lanes,
    crossing_windows,
    fixed_keepouts,
    via_keepout,
    max_changes_per_lane,
    global_allowed_layer_mask,
    max_crossing_states,
    max_layer_states,
    max_backbones,
    parse_err,
    ..
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else if let Some(fr) = bus_frame {
        plan_bus_layers_and_vias(&BusPlanRequest {
            lanes,
            available_layers,
            frame: fr,
            crossing_windows,
            fixed_keepouts,
            transition: LayerTransitionRule {
                max_changes_per_lane,
                global_allowed_layer_mask,
                via_keepout,
            },
            max_crossing_states,
            max_layer_states,
            max_backbone_candidates: max_backbones,
        })
        .map_err(|e| format!("{e:?}"))
    } else {
        Err("missing FRAME in BUS_PLAN".to_string())
    };
    match result {
        Ok(plan) => {
            let obj_val = plan.objective.physical_barrels
                + 5 * plan.objective.over_two_via_charge
                + plan.objective.soft_cut_charge;
            let _ = writeln!(
                out,
                "OK_BUS_PLAN {} {} {} {} {} {} {} {} {}",
                plan.lanes.len(),
                plan.crossings.len(),
                plan.objective.layer_changes,
                plan.objective.physical_barrels,
                plan.objective.lower_bound_vias,
                obj_val,
                plan.stats.crossing_states,
                plan.stats.layer_states,
                if plan.optimality_proved { 1 } else { 0 }
            );
            for (si, &er) in plan.permutation.iter().enumerate() {
                let _ = writeln!(out, "PERM\t{si}\t{er}");
            }
            for &bi in &plan.planar_backbone {
                if let Some(l) = plan.lanes.get(bi) {
                    let _ = writeln!(out, "BACKBONE\t{}", sanitize_field(&l.lane_id));
                }
            }
            for l in &plan.lanes {
                let _ = writeln!(
                    out,
                    "LANE_PLAN\t{}\t{}\t{}\t{}\t{}",
                    sanitize_field(&l.lane_id),
                    if l.backbone { 1 } else { 0 },
                    l.allowed_layer_mask,
                    l.runs.len(),
                    l.via_indices.len()
                );
                for (ord, r) in l.runs.iter().enumerate() {
                    let _ = writeln!(
                        out,
                        "RUN\t{}\t{}\t{}\t{}\t{}\t{}",
                        sanitize_field(&l.lane_id),
                        ord,
                        r.u_lo_nm,
                        r.u_hi_nm,
                        r.offset_nm,
                        r.layer
                    );
                }
            }
            for c in &plan.crossings {
                let _ = writeln!(
                    out,
                    "CROSS\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    c.pair.i,
                    c.pair.j,
                    c.u_nm,
                    c.static_lane,
                    c.moving_lane,
                    c.layer_i,
                    c.layer_j
                );
            }
            for v in &plan.vias {
                let lid = plan
                    .lanes
                    .get(v.lane_index)
                    .map(|l| l.lane_id.as_str())
                    .unwrap_or("");
                let _ = writeln!(
                    out,
                    "VIA\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    sanitize_field(lid),
                    v.ordinal,
                    v.u_nm,
                    v.x_nm,
                    v.y_nm,
                    v.from_layer,
                    v.to_layer,
                    v.radius_nm,
                    v.pair_barrel_offset_nm,
                    if v.hard { 1 } else { 0 }
                );
            }
            for h in bus_plan_default_route_hints(&plan) {
                match h {
                    RouteHint3D::PlanCorridor {
                        connection_id,
                        layer,
                        bounds,
                        hard,
                        penalty,
                    } => {
                        let _ = writeln!(
                            out,
                            "PLAN_CORRIDOR\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                            sanitize_field(&connection_id),
                            layer,
                            bounds.min_x_nm,
                            bounds.min_y_nm,
                            bounds.max_x_nm,
                            bounds.max_y_nm,
                            if hard { 1 } else { 0 },
                            penalty
                        );
                    }
                    RouteHint3D::LayerMask {
                        connection_id,
                        u_lo_nm,
                        u_hi_nm,
                        allowed_mask,
                        wrong_layer_penalty,
                    } => {
                        let _ = writeln!(
                            out,
                            "PLAN_MASK\t{}\t{}\t{}\t{}\t{}",
                            sanitize_field(&connection_id),
                            u_lo_nm,
                            u_hi_nm,
                            allowed_mask,
                            wrong_layer_penalty
                        );
                    }
                    RouteHint3D::ViaCorridor {
                        connection_id,
                        ordinal,
                        x_nm,
                        y_nm,
                        from_layer,
                        to_layer,
                        radius_nm,
                        hard,
                    } => {
                        let _ = writeln!(
                            out,
                            "PLAN_VIA\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                            sanitize_field(&connection_id),
                            ordinal,
                            x_nm,
                            y_nm,
                            from_layer,
                            to_layer,
                            radius_nm,
                            if hard { 1 } else { 0 }
                        );
                    }
                    _ => {}
                }
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}
