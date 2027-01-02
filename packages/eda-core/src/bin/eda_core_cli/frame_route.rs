use crate::parse::{parse_box, parse_i32, parse_i64, parse_u32, parse_u64, sanitize_field};
use eda_core::relaxed::{solve_relaxed, ExitPin, RelaxedPart, RelaxedRequest, Side};
use eda_core::router3d::{
    route_3d_materialized_with_budget, CoarseMapSpec, Obstacle3D, Pad3D, Route3DRequest,
    RouteConnection, RouteHint3D, SegmentObstacle3D,
};
use eda_core::voxel3d::CoarsePartBox;
use eda_core::{solve_peripherals, BoundsNm, Peripheral, PlacementProblem, PointNm};
use std::io::Write;

pub(crate) struct ProblemFrame {
    gap_nm: i64,
    grid_nm: i64,
    max_reach_nm: i64,
    usable: Option<BoundsNm>,
    anchor: Option<BoundsNm>,
    obstacles: Vec<BoundsNm>,
    parts: Vec<Peripheral>,
    parse_err: Option<String>,
}

pub(crate) fn open_problem(rest: &str) -> ProblemFrame {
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
    ProblemFrame {
        gap_nm,
        grid_nm,
        max_reach_nm,
        usable: None,
        anchor: None,
        obstacles: Vec::new(),
        parts: Vec::new(),
        parse_err,
    }
}

pub(crate) fn feed_problem(frame: &mut ProblemFrame, trimmed: &str) {
    let ProblemFrame {
    usable,
    anchor,
    obstacles,
    parts,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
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

pub(crate) fn finish_problem<W: Write>(frame: ProblemFrame, out: &mut W) {
    let ProblemFrame {
    gap_nm,
    grid_nm,
    max_reach_nm,
    usable,
    anchor,
    obstacles,
    parts,
    parse_err,
    } = frame;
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
}

pub(crate) struct Route3DFrame {
    grid_nm: i64,
    track_width_nm: i64,
    clearance_nm: i64,
    via_hole_nm: i64,
    via_diameter_nm: i64,
    allow_vias: bool,
    layers: Vec<i32>,
    time_budget_ms: Option<u64>,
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
}

pub(crate) fn open_route3d(rest: &str) -> Route3DFrame {
    let mut it = rest.split_whitespace();
    let mut parse_err = None;
    let parsed = (|| -> Result<(i64, i64, i64, i64, i64, bool, Vec<i32>, Option<u64>), String> {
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
        let time_budget_ms = match it.next() {
            Some(tok) if !tok.is_empty() => Some(parse_u64(Some(tok), "time_budget_ms")?),
            _ => None,
        };
        Ok((
            grid_nm,
            track_width_nm,
            clearance_nm,
            via_hole_nm,
            via_diameter_nm,
            allow_vias,
            layers,
            time_budget_ms,
        ))
    })();
    let (
        grid_nm,
        track_width_nm,
        clearance_nm,
        via_hole_nm,
        via_diameter_nm,
        allow_vias,
        layers,
        time_budget_ms,
    ) = match parsed {
        Ok(v) => v,
        Err(e) => {
            parse_err = Some(e);
            (50_800, 150_000, 150_000, 250_000, 450_000, true, vec![1, 2], None)
        }
    };
    Route3DFrame {
        grid_nm,
        track_width_nm,
        clearance_nm,
        via_hole_nm,
        via_diameter_nm,
        allow_vias,
        layers,
        time_budget_ms,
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
    }
}

pub(crate) fn feed_route3d(frame: &mut Route3DFrame, line: &str, trimmed: &str) {
    let Route3DFrame {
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
    } = frame;
    if parse_err.is_some() {
        return;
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
                        width_nm: if cols.len() >= 19 && !cols[18].trim().is_empty() {
                            let w = parse_i64(Some(cols[18]), "conn.width_nm")?;
                            if w > 0 { Some(w) } else { None }
                        } else {
                            None
                        },
                        clearance_nm: if cols.len() >= 20 && !cols[19].trim().is_empty() {
                            let c = parse_i64(Some(cols[19]), "conn.clearance_nm")?;
                            if c >= 0 { Some(c) } else { None }
                        } else {
                            None
                        },
                        via_hole_nm: if cols.len() >= 21 && !cols[20].trim().is_empty() {
                            let vh = parse_i64(Some(cols[20]), "conn.via_hole_nm")?;
                            if vh > 0 { Some(vh) } else { None }
                        } else {
                            None
                        },
                        via_diameter_nm: if cols.len() >= 22 && !cols[21].trim().is_empty() {
                            let vd = parse_i64(Some(cols[21]), "conn.via_diameter_nm")?;
                            if vd > 0 { Some(vd) } else { None }
                        } else {
                            None
                        },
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
            "HINT_SOFT_KEEPOUT" => {
                let parsed = (|| -> Result<RouteHint3D, String> {
                    if cols.len() < 8 {
                        return Err("HINT_SOFT_KEEPOUT requires 8 tab columns".to_string());
                    }
                    Ok(RouteHint3D::SoftKeepout {
                        layer: parse_i32(Some(cols[1]), "soft_keepout.layer")?,
                        bounds: BoundsNm {
                            min_x_nm: parse_i64(Some(cols[2]), "soft_keepout.min_x")?,
                            min_y_nm: parse_i64(Some(cols[3]), "soft_keepout.min_y")?,
                            max_x_nm: parse_i64(Some(cols[4]), "soft_keepout.max_x")?,
                            max_y_nm: parse_i64(Some(cols[5]), "soft_keepout.max_y")?,
                        },
                        allow_net: cols[6].to_string(),
                        penalty: parse_u32(Some(cols[7]), "soft_keepout.penalty")?,
                    })
                })();
                match parsed {
                    Ok(h) => hints.push(h),
                    Err(e) => *parse_err = Some(e),
                }
            }
            "PLAN_CORRIDOR" => {
                let parsed = (|| -> Result<RouteHint3D, String> {
                    if cols.len() < 9 {
                        return Err("PLAN_CORRIDOR requires 9 tab columns".to_string());
                    }
                    Ok(RouteHint3D::PlanCorridor {
                        connection_id: cols[1].to_string(),
                        layer: parse_i32(Some(cols[2]), "plan_corridor.layer")?,
                        bounds: BoundsNm {
                            min_x_nm: parse_i64(Some(cols[3]), "plan_corridor.min_x")?,
                            min_y_nm: parse_i64(Some(cols[4]), "plan_corridor.min_y")?,
                            max_x_nm: parse_i64(Some(cols[5]), "plan_corridor.max_x")?,
                            max_y_nm: parse_i64(Some(cols[6]), "plan_corridor.max_y")?,
                        },
                        hard: parse_i32(Some(cols[7]), "plan_corridor.hard")? != 0,
                        penalty: parse_u32(Some(cols[8]), "plan_corridor.penalty")?,
                    })
                })();
                match parsed {
                    Ok(h) => hints.push(h),
                    Err(e) => *parse_err = Some(e),
                }
            }
            "PLAN_MASK" => {
                let parsed = (|| -> Result<RouteHint3D, String> {
                    if cols.len() < 6 {
                        return Err("PLAN_MASK requires 6 tab columns".to_string());
                    }
                    Ok(RouteHint3D::LayerMask {
                        connection_id: cols[1].to_string(),
                        u_lo_nm: parse_i64(Some(cols[2]), "plan_mask.u_lo")?,
                        u_hi_nm: parse_i64(Some(cols[3]), "plan_mask.u_hi")?,
                        allowed_mask: parse_u64(Some(cols[4]), "plan_mask.mask")?,
                        wrong_layer_penalty: parse_u32(Some(cols[5]), "plan_mask.penalty")?,
                    })
                })();
                match parsed {
                    Ok(h) => hints.push(h),
                    Err(e) => *parse_err = Some(e),
                }
            }
            "PLAN_VIA" => {
                let parsed = (|| -> Result<RouteHint3D, String> {
                    if cols.len() < 9 {
                        return Err("PLAN_VIA requires 9 tab columns".to_string());
                    }
                    let ord = parse_i64(Some(cols[2]), "plan_via.ordinal")?;
                    if ord < 0 {
                        return Err("plan_via.ordinal must be non-negative".to_string());
                    }
                    Ok(RouteHint3D::ViaCorridor {
                        connection_id: cols[1].to_string(),
                        ordinal: ord as usize,
                        x_nm: parse_i64(Some(cols[3]), "plan_via.x")?,
                        y_nm: parse_i64(Some(cols[4]), "plan_via.y")?,
                        from_layer: parse_i32(Some(cols[5]), "plan_via.from_layer")?,
                        to_layer: parse_i32(Some(cols[6]), "plan_via.to_layer")?,
                        radius_nm: parse_i64(Some(cols[7]), "plan_via.radius")?,
                        hard: parse_i32(Some(cols[8]), "plan_via.hard")? != 0,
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

pub(crate) fn finish_route3d<W: Write>(frame: Route3DFrame, out: &mut W) {
    let Route3DFrame {
    grid_nm,
    track_width_nm,
    clearance_nm,
    via_hole_nm,
    via_diameter_nm,
    allow_vias,
    layers,
    time_budget_ms,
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
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else {
        match (window, usable) {
            (Some(win), Some(us)) => route_3d_materialized_with_budget(
                &Route3DRequest {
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
                },
                time_budget_ms,
            ),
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
            {
                let v = &res.verification;
                let conflicts_str = match v.conflicts {
                    Some(n) => n.to_string(),
                    None => "-".to_string(),
                };
                let stop_str = v.stop_reason.as_deref().unwrap_or("-");
                let _ = writeln!(
                    out,
                    "VERIFY_V1\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    v.expected_edges,
                    v.connected_edges,
                    if v.complete { 1 } else { 0 },
                    conflicts_str,
                    v.conflicts_lower_bound,
                    if v.spacing_pass { 1 } else { 0 },
                    v.checked_pairs,
                    sanitize_field(stop_str)
                );
            }
            if let Some(hm) = res.congestion_v2 {
                let total_runs = hm.runs.len();
                let sent_runs = total_runs.min(2048);
                let complete = sent_runs == total_runs;
                if total_runs > 0 {
                    let layers_csv: Vec<String> =
                        hm.layers.iter().map(|l| l.to_string()).collect();
                    let _ = writeln!(
                        out,
                        "CONG_V2_META\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                        hm.origin_nm.x_nm,
                        hm.origin_nm.y_nm,
                        hm.pitch_nm,
                        hm.shape_zyx[0],
                        hm.shape_zyx[1],
                        hm.shape_zyx[2],
                        hm.round,
                        layers_csv.join(","),
                        total_runs,
                        sent_runs,
                        if complete { 1 } else { 0 }
                    );
                    for r in hm.runs.into_iter().take(2048) {
                        let _ = writeln!(
                            out,
                            "CONG_V2_RUN\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                            r.z,
                            r.y,
                            r.x0,
                            r.len,
                            r.overflow,
                            r.history,
                            r.age,
                            r.endpoint_seed
                        );
                    }
                }
            }
            if res.budget_stopped {
                let _ = writeln!(out, "BUDGET_STOPPED\t1");
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}

pub(crate) struct RelaxedFrame {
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
}

pub(crate) fn open_relaxed(rest: &str) -> RelaxedFrame {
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
    RelaxedFrame {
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
    }
}

pub(crate) fn feed_relaxed(frame: &mut RelaxedFrame, line: &str, trimmed: &str) {
    let RelaxedFrame {
    usable,
    anchor,
    obstacles,
    exit_pins,
    parts,
    pairs,
    chains,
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

pub(crate) fn finish_relaxed<W: Write>(frame: RelaxedFrame, out: &mut W) {
    let RelaxedFrame {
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
    } = frame;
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
}
