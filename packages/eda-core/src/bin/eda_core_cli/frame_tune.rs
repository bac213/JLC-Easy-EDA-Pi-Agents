use crate::frames::ActiveFrame;
use crate::parse::{parse_box, parse_f64_fin, parse_i128, parse_i32, parse_i64, parse_u64, sanitize_field};
use eda_core::length_match::{
    tune_bus_delay_group, tune_diff_pair_span, tune_single_span, BusDelayTuneRequest,
    BusLaneTuneKind, BusTuneLaneSpec, CavitySplitMode, DiffTuneRequest, FixedCopperRun,
    FixedViaTransition, JlcpcbStackupPreset, LayerPropagationKind, LayerStackupTiming,
    LayerTimingEntry, SharedCavityRegion, SingleTuneRequest, TargetDelaySpec, TuningZone,
    ViaDelayModel,
};
use eda_core::{BoundsNm, PointNm};
use std::collections::BTreeMap;
use std::io::Write;

pub(crate) struct TuneSingleFrame {
    layer: i32,
    ref_plane_id: i32,
    width_nm: i64,
    self_gap_nm: i64,
    obs_clr_nm: i64,
    miter_nm: i64,
    step_nm: i64,
    h_step_nm: i64,
    max_cands: usize,
    zone_bounds: Option<BoundsNm>,
    span: Option<(String, PointNm, PointNm, i64, i64, i64)>,
    obstacles: Vec<BoundsNm>,
    parse_err: Option<String>,
}

pub(crate) struct TuneDiffFrame {
    layer: i32,
    ref_plane_id: i32,
    width_nm: i64,
    self_gap_nm: i64,
    obs_clr_nm: i64,
    miter_nm: i64,
    step_nm: i64,
    h_step_nm: i64,
    max_cands: usize,
    zone_bounds: Option<BoundsNm>,
    pair: Option<(String, String, String, PointNm, PointNm, PointNm, PointNm, i64, i64, i64, i64)>,
    limits: Option<(f64, f64, f64, f64, Option<f64>)>,
    obstacles: Vec<BoundsNm>,
    parse_err: Option<String>,
}

pub(crate) fn open_tune_single_or_diff(tag: &str, rest: &str) -> ActiveFrame {
    let mut it = rest.split_whitespace();
    let mut parse_err = None;
    let parsed = (|| -> Result<(i32, i32, i64, i64, i64, i64, i64, i64, usize), String> {
        Ok((
            parse_i32(it.next(), "layer")?,
            parse_i32(it.next(), "ref_plane_id")?,
            parse_i64(it.next(), "width_nm")?,
            parse_i64(it.next(), "self_gap_nm")?,
            parse_i64(it.next(), "obs_clr_nm")?,
            parse_i64(it.next(), "miter_nm")?,
            parse_i64(it.next(), "step_nm")?,
            parse_i64(it.next(), "h_step_nm")?,
            parse_i64(it.next(), "max_cands")?.clamp(64, 100_000) as usize,
        ))
    })();
    let (layer, ref_plane_id, width_nm, self_gap_nm, obs_clr_nm, miter_nm, step_nm, h_step_nm, max_cands) =
        match parsed {
            Ok(v) => v,
            Err(e) => {
                parse_err = Some(e);
                (1, 2, 200_000, 200_000, 150_000, 150_000, 250_000, 100_000, 4000)
            }
        };
    if tag == "TUNE_SINGLE" {
        ActiveFrame::TuneSingle(TuneSingleFrame {
            layer,
            ref_plane_id,
            width_nm,
            self_gap_nm,
            obs_clr_nm,
            miter_nm,
            step_nm,
            h_step_nm,
            max_cands,
            zone_bounds: None,
            span: None,
            obstacles: Vec::new(),
            parse_err,
        })
    } else {
        ActiveFrame::TuneDiff(TuneDiffFrame {
            layer,
            ref_plane_id,
            width_nm,
            self_gap_nm,
            obs_clr_nm,
            miter_nm,
            step_nm,
            h_step_nm,
            max_cands,
            zone_bounds: None,
            pair: None,
            limits: None,
            obstacles: Vec::new(),
            parse_err,
        })
    }
}

pub(crate) fn feed_tune_single(frame: &mut TuneSingleFrame, trimmed: &str) {
    let TuneSingleFrame {
    zone_bounds,
    span,
    obstacles,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
    }
    if let Some(rest) = trimmed.strip_prefix("ZONE ") {
        match parse_box(rest.split_whitespace(), "zone") {
            Ok(b) => *zone_bounds = Some(b),
            Err(e) => *parse_err = Some(e),
        }
    } else if let Some(rest) = trimmed.strip_prefix("OBS ") {
        match parse_box(rest.split_whitespace(), "obs") {
            Ok(b) => obstacles.push(b),
            Err(e) => *parse_err = Some(e),
        }
    } else if trimmed.starts_with("SPAN\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<(String, PointNm, PointNm, i64, i64, i64), String> {
            if cols.len() < 9 {
                return Err("SPAN requires 9 tab columns".to_string());
            }
            Ok((
                cols[1].to_string(),
                PointNm { x_nm: parse_i64(Some(cols[2]), "sx")?, y_nm: parse_i64(Some(cols[3]), "sy")? },
                PointNm { x_nm: parse_i64(Some(cols[4]), "ex")?, y_nm: parse_i64(Some(cols[5]), "ey")? },
                parse_i64(Some(cols[6]), "fixed_tail_nm")?,
                parse_i64(Some(cols[7]), "target_nm")?,
                parse_i64(Some(cols[8]), "tol_nm")?,
            ))
        })();
        match parsed {
            Ok(s) => *span = Some(s),
            Err(e) => *parse_err = Some(e),
        }
    } else {
        *parse_err = Some(format!("unknown TUNE_SINGLE directive: {trimmed}"));
    }
}

pub(crate) fn finish_tune_single<W: Write>(frame: TuneSingleFrame, out: &mut W) {
    let TuneSingleFrame {
    layer,
    ref_plane_id,
    width_nm,
    self_gap_nm,
    obs_clr_nm,
    miter_nm,
    step_nm,
    h_step_nm,
    max_cands,
    zone_bounds,
    span,
    obstacles,
    parse_err,
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else {
        match (zone_bounds, span) {
            (Some(bounds), Some((net, start, end, fixed_tail_len_nm, target_len_nm, tol_nm))) => {
                tune_single_span(&SingleTuneRequest {
                    net,
                    start,
                    end,
                    fixed_tail_len_nm,
                    target_len_nm,
                    tol_nm,
                    zone: TuningZone {
                        bounds,
                        layer,
                        ref_plane_id,
                        width_nm,
                        self_gap_nm,
                        obstacle_clearance_nm: obs_clr_nm,
                        miter_nm,
                        step_nm,
                        height_step_nm: h_step_nm,
                        obstacles,
                    },
                    max_candidates: max_cands,
                })
                .map_err(|e| format!("{e:?}"))
            }
            _ => Err("missing ZONE or SPAN in TUNE_SINGLE".to_string()),
        }
    };
    match result {
        Ok(res) => {
            let _ = writeln!(
                out,
                "OK_TUNE_SINGLE {} {} {} {} {} {:.6}",
                res.points.len(),
                res.bumps_placed,
                res.candidates_checked,
                res.total_len_lo_nm,
                res.total_len_hi_nm,
                res.total_len_mm
            );
            for pt in res.points {
                let _ = writeln!(out, "PT {} {}", pt.x_nm, pt.y_nm);
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}

pub(crate) fn feed_tune_diff(frame: &mut TuneDiffFrame, trimmed: &str) {
    let TuneDiffFrame {
    zone_bounds,
    pair,
    limits,
    obstacles,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
    }
    if let Some(rest) = trimmed.strip_prefix("ZONE ") {
        match parse_box(rest.split_whitespace(), "zone") {
            Ok(b) => *zone_bounds = Some(b),
            Err(e) => *parse_err = Some(e),
        }
    } else if let Some(rest) = trimmed.strip_prefix("OBS ") {
        match parse_box(rest.split_whitespace(), "obs") {
            Ok(b) => obstacles.push(b),
            Err(e) => *parse_err = Some(e),
        }
    } else if let Some(rest) = trimmed.strip_prefix("LIMITS ") {
        let mut it = rest.split_whitespace();
        let pf64 = |tok: Option<&str>, f: &str| -> Result<f64, String> {
            let v = tok.ok_or_else(|| format!("missing {f}"))?.parse::<f64>().map_err(|_| format!("invalid f64 {f}"))?;
            if !v.is_finite() { return Err(format!("non-finite {f}")); }
            Ok(v)
        };
        let parsed = (|| -> Result<(f64, f64, f64, f64, Option<f64>), String> {
            let max_skew = pf64(it.next(), "max_skew_mm")?;
            let min_gap = pf64(it.next(), "min_edge_gap_mm")?;
            let max_gap = pf64(it.next(), "max_edge_gap_mm")?;
            let min_ratio = pf64(it.next(), "min_parallel_ratio")?;
            let unc = pf64(it.next(), "max_uncoupled_mm")?;
            Ok((max_skew, min_gap, max_gap, min_ratio, if unc >= 0.0 { Some(unc) } else { None }))
        })();
        match parsed {
            Ok(l) => *limits = Some(l),
            Err(e) => *parse_err = Some(e),
        }
    } else if trimmed.starts_with("PAIR\t") {
        let cols: Vec<&str> = trimmed.split('\t').collect();
        let parsed = (|| -> Result<(String, String, String, PointNm, PointNm, PointNm, PointNm, i64, i64, i64, i64), String> {
            if cols.len() < 16 {
                return Err("PAIR requires 16 tab columns".to_string());
            }
            Ok((
                cols[1].to_string(),
                cols[2].to_string(),
                cols[3].to_string(),
                PointNm { x_nm: parse_i64(Some(cols[4]), "psx")?, y_nm: parse_i64(Some(cols[5]), "psy")? },
                PointNm { x_nm: parse_i64(Some(cols[6]), "pex")?, y_nm: parse_i64(Some(cols[7]), "pey")? },
                PointNm { x_nm: parse_i64(Some(cols[8]), "nsx")?, y_nm: parse_i64(Some(cols[9]), "nsy")? },
                PointNm { x_nm: parse_i64(Some(cols[10]), "nex")?, y_nm: parse_i64(Some(cols[11]), "ney")? },
                parse_i64(Some(cols[12]), "p_tail")?,
                parse_i64(Some(cols[13]), "n_tail")?,
                parse_i64(Some(cols[14]), "target_nm")?,
                parse_i64(Some(cols[15]), "tol_nm")?,
            ))
        })();
        match parsed {
            Ok(p) => *pair = Some(p),
            Err(e) => *parse_err = Some(e),
        }
    } else {
        *parse_err = Some(format!("unknown TUNE_DIFF directive: {trimmed}"));
    }
}

pub(crate) fn finish_tune_diff<W: Write>(frame: TuneDiffFrame, out: &mut W) {
    let TuneDiffFrame {
    layer,
    ref_plane_id,
    width_nm,
    self_gap_nm,
    obs_clr_nm,
    miter_nm,
    step_nm,
    h_step_nm,
    max_cands,
    zone_bounds,
    pair,
    limits,
    obstacles,
    parse_err,
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else {
        match (zone_bounds, pair, limits) {
            (
                Some(bounds),
                Some((pair_name, pos_net, neg_net, pos_start, pos_end, neg_start, neg_end, pos_fixed_tail_nm, neg_fixed_tail_nm, target_len_nm, tol_nm)),
                Some((max_skew_mm, min_edge_gap_mm, max_edge_gap_mm, min_parallel_ratio, max_uncoupled_span_mm)),
            ) => tune_diff_pair_span(&DiffTuneRequest {
                pair_name,
                pos_net,
                neg_net,
                pos_start,
                pos_end,
                neg_start,
                neg_end,
                pos_fixed_tail_nm,
                neg_fixed_tail_nm,
                target_len_nm,
                tol_nm,
                max_skew_mm,
                min_edge_gap_mm,
                max_edge_gap_mm,
                min_parallel_ratio,
                max_uncoupled_span_mm,
                zone: TuningZone {
                    bounds,
                    layer,
                    ref_plane_id,
                    width_nm,
                    self_gap_nm,
                    obstacle_clearance_nm: obs_clr_nm,
                    miter_nm,
                    step_nm,
                    height_step_nm: h_step_nm,
                    obstacles,
                },
                max_candidates: max_cands,
            })
            .map_err(|e| format!("{e:?}")),
            _ => Err("missing ZONE, PAIR, or LIMITS in TUNE_DIFF".to_string()),
        }
    };
    match result {
        Ok(res) => {
            let _ = writeln!(
                out,
                "OK_TUNE_DIFF {} {} {} {} {:.6} {:.6} {:.6} {}",
                res.pos_points.len(),
                res.neg_points.len(),
                res.bumps_placed,
                res.candidates_checked,
                res.after_audit.delta_len_mm,
                res.after_audit.parallel_ratio,
                res.after_audit.max_uncoupled_span_mm,
                if res.after_audit.commit_ready { 1 } else { 0 }
            );
            for pt in res.pos_points {
                let _ = writeln!(out, "POS_PT {} {}", pt.x_nm, pt.y_nm);
            }
            for pt in res.neg_points {
                let _ = writeln!(out, "NEG_PT {} {}", pt.x_nm, pt.y_nm);
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}

pub(crate) struct TuneBusFrame {
    group_name: String,
    inter_lane_clearance_nm: i64,
    obstacle_clearance_nm: i64,
    max_candidates_per_lane: usize,
    stackup: LayerStackupTiming,
    target: Option<TargetDelaySpec>,
    regions: Vec<SharedCavityRegion>,
    lanes: Vec<BusTuneLaneSpec>,
    parse_err: Option<String>,
}

pub(crate) fn open_tune_bus(rest: &str) -> TuneBusFrame {
    let mut it = rest.split_whitespace();
    let mut parse_err = None;
    let parsed = (|| -> Result<(String, i64, i64, usize), String> {
        let group = it.next().ok_or_else(|| "missing group_name".to_string())?.to_string();
        let inter_clr = parse_i64(it.next(), "inter_lane_clr_nm")?;
        let obs_clr = parse_i64(it.next(), "obs_clr_nm")?;
        let max_c = parse_i64(it.next(), "max_cands_per_lane")?.clamp(64, 100_000) as usize;
        Ok((group, inter_clr, obs_clr, max_c))
    })();
    let (group_name, inter_lane_clearance_nm, obstacle_clearance_nm, max_candidates_per_lane) =
        match parsed {
            Ok(v) => v,
            Err(e) => {
                parse_err = Some(e);
                ("GROUP".to_string(), 200_000, 150_000, 4000)
            }
        };
    TuneBusFrame {
        group_name,
        inter_lane_clearance_nm,
        obstacle_clearance_nm,
        max_candidates_per_lane,
        stackup: LayerStackupTiming {
            layers: BTreeMap::new(),
            via_model: ViaDelayModel::default(),
        },
        target: None,
        regions: Vec::new(),
        lanes: Vec::new(),
        parse_err,
    }
}

pub(crate) fn feed_tune_bus(frame: &mut TuneBusFrame, trimmed: &str) {
    let TuneBusFrame {
    stackup,
    target,
    regions,
    lanes,
    parse_err,
    ..
    } = frame;
    if parse_err.is_some() {
        return;
    }
    let cols: Vec<&str> = trimmed.split('\t').collect();
    match cols[0] {
        "STACKUP_PRESET" => {
            if cols.len() < 2 {
                *parse_err = Some("STACKUP_PRESET requires 2 tab columns".to_string());
            } else {
                let preset = match cols[1] {
                    "jlc_2l" => Some(JlcpcbStackupPreset::Fr4TwoLayer16mm),
                    "jlc_4l_7628" => Some(JlcpcbStackupPreset::Fr4FourLayerJlc04161h7628),
                    "jlc_4l_3313" => Some(JlcpcbStackupPreset::Fr4FourLayerJlc04161h3313),
                    "jlc_6l_3313" => Some(JlcpcbStackupPreset::Fr4SixLayerJlc06161h3313),
                    _ => None,
                };
                if let Some(p) = preset {
                    *stackup = LayerStackupTiming::jlcpcb_preset(p);
                } else {
                    *parse_err = Some(format!("unknown STACKUP_PRESET: {}", cols[1]));
                }
            }
        }
        "STACKUP_LAYER" => {
            let parsed = (|| -> Result<LayerTimingEntry, String> {
                if cols.len() < 6 {
                    return Err("STACKUP_LAYER requires 6 tab columns".to_string());
                }
                let kind = match cols[2] {
                    "microstrip" => LayerPropagationKind::Microstrip,
                    "stripline" => LayerPropagationKind::Stripline,
                    "dual_stripline" => LayerPropagationKind::DualStripline,
                    "cpw" => LayerPropagationKind::CoplanarWaveguide,
                    other => return Err(format!("unknown propagation kind: {other}")),
                };
                Ok(LayerTimingEntry {
                    layer_id: parse_i32(Some(cols[1]), "stackup.layer_id")?,
                    kind,
                    delay_lo_fs_per_mm: parse_u64(Some(cols[3]), "stackup.delay_lo")?,
                    delay_hi_fs_per_mm: parse_u64(Some(cols[4]), "stackup.delay_hi")?,
                    z_elevation_nm: parse_i64(Some(cols[5]), "stackup.z_elev")?,
                })
            })();
            match parsed {
                Ok(e) => {
                    stackup.layers.insert(e.layer_id, e);
                }
                Err(e) => *parse_err = Some(e),
            }
        }
        "VIA_MODEL" => {
            let parsed = (|| -> Result<ViaDelayModel, String> {
                if cols.len() < 5 {
                    return Err("VIA_MODEL requires 5 tab columns".to_string());
                }
                Ok(ViaDelayModel {
                    barrel_fs_per_mm: parse_u64(Some(cols[1]), "via.barrel")?,
                    pad_cap_fs: parse_u64(Some(cols[2]), "via.pad_cap")?,
                    stub_extra_fs_per_mm: parse_u64(Some(cols[3]), "via.stub_extra")?,
                    max_stub_nm: parse_i64(Some(cols[4]), "via.max_stub")?,
                })
            })();
            match parsed {
                Ok(vm) => stackup.via_model = vm,
                Err(e) => *parse_err = Some(e),
            }
        }
        "TARGET" => {
            let parsed = (|| -> Result<TargetDelaySpec, String> {
                if cols.len() < 5 {
                    return Err("TARGET requires 5 tab columns".to_string());
                }
                let arg1 = parse_i128(Some(cols[2]), "target.arg")?;
                let arg2 = parse_i128(Some(cols[3]), "target.offset")?;
                let tol = parse_i128(Some(cols[4]), "target.tol")?;
                match cols[1] {
                    "explicit" => Ok(TargetDelaySpec::ExplicitFs {
                        target_fs: arg1,
                        tol_fs: tol,
                    }),
                    "auto_slowest" => Ok(TargetDelaySpec::AutoSlowestLane {
                        headroom_fs: arg2,
                        tol_fs: tol,
                    }),
                    "ref_lane" => {
                        if arg1 < 0 {
                            return Err("ref_lane index must be non-negative".to_string());
                        }
                        Ok(TargetDelaySpec::RelativeToReference {
                            ref_lane_index: arg1 as usize,
                            offset_fs: arg2,
                            tol_fs: tol,
                        })
                    }
                    other => Err(format!("unknown TARGET mode: {other}")),
                }
            })();
            match parsed {
                Ok(t) => *target = Some(t),
                Err(e) => *parse_err = Some(e),
            }
        }
        "REGION" => {
            let parsed = (|| -> Result<SharedCavityRegion, String> {
                if cols.len() < 8 {
                    return Err("REGION requires 8 tab columns".to_string());
                }
                let rid = parse_i64(Some(cols[1]), "region.id")?;
                if rid < 0 {
                    return Err("region.id must be non-negative".to_string());
                }
                let mut neigh = Vec::new();
                for tok in cols[7].split(',') {
                    if !tok.is_empty() {
                        let li = parse_i64(Some(tok), "region.neighbor")?;
                        if li < 0 {
                            return Err("region neighbor must be non-negative".to_string());
                        }
                        neigh.push(li as usize);
                    }
                }
                Ok(SharedCavityRegion {
                    region_id: rid as usize,
                    layer: parse_i32(Some(cols[2]), "region.layer")?,
                    bounds: BoundsNm {
                        min_x_nm: parse_i64(Some(cols[3]), "region.min_x")?,
                        min_y_nm: parse_i64(Some(cols[4]), "region.min_y")?,
                        max_x_nm: parse_i64(Some(cols[5]), "region.max_x")?,
                        max_y_nm: parse_i64(Some(cols[6]), "region.max_y")?,
                    },
                    static_obstacles: Vec::new(),
                    neighbor_lanes: neigh,
                })
            })();
            match parsed {
                Ok(r) => regions.push(r),
                Err(e) => *parse_err = Some(e),
            }
        }
        "REGION_OBS" => {
            let parsed = (|| -> Result<(usize, BoundsNm), String> {
                if cols.len() < 6 {
                    return Err("REGION_OBS requires 6 tab columns".to_string());
                }
                let rid = parse_i64(Some(cols[1]), "robs.id")?;
                if rid < 0 {
                    return Err("robs.id must be non-negative".to_string());
                }
                Ok((
                    rid as usize,
                    BoundsNm {
                        min_x_nm: parse_i64(Some(cols[2]), "robs.min_x")?,
                        min_y_nm: parse_i64(Some(cols[3]), "robs.min_y")?,
                        max_x_nm: parse_i64(Some(cols[4]), "robs.max_x")?,
                        max_y_nm: parse_i64(Some(cols[5]), "robs.max_y")?,
                    },
                ))
            })();
            match parsed {
                Ok((rid, b)) => {
                    if let Some(r) = regions.iter_mut().find(|r| r.region_id == rid) {
                        r.static_obstacles.push(b);
                    } else {
                        *parse_err = Some(format!("REGION_OBS unknown region {rid}"));
                    }
                }
                Err(e) => *parse_err = Some(e),
            }
        }
        "LANE_SINGLE" => {
            let parsed = (|| -> Result<BusTuneLaneSpec, String> {
                if cols.len() < 14 {
                    return Err("LANE_SINGLE requires 14 tab columns".to_string());
                }
                Ok(BusTuneLaneSpec {
                    lane_id: cols[1].to_string(),
                    tune_layer: parse_i32(Some(cols[3]), "ls.layer")?,
                    ref_plane_id: parse_i32(Some(cols[4]), "ls.ref_plane")?,
                    width_nm: parse_i64(Some(cols[5]), "ls.width")?,
                    self_gap_nm: parse_i64(Some(cols[6]), "ls.self_gap")?,
                    miter_nm: parse_i64(Some(cols[7]), "ls.miter")?,
                    step_nm: parse_i64(Some(cols[8]), "ls.step")?,
                    height_step_nm: parse_i64(Some(cols[9]), "ls.h_step")?,
                    kind: BusLaneTuneKind::Single {
                        net: cols[2].to_string(),
                        start: PointNm {
                            x_nm: parse_i64(Some(cols[10]), "ls.sx")?,
                            y_nm: parse_i64(Some(cols[11]), "ls.sy")?,
                        },
                        end: PointNm {
                            x_nm: parse_i64(Some(cols[12]), "ls.ex")?,
                            y_nm: parse_i64(Some(cols[13]), "ls.ey")?,
                        },
                        fixed_runs: Vec::new(),
                        fixed_vias: Vec::new(),
                    },
                })
            })();
            match parsed {
                Ok(l) => lanes.push(l),
                Err(e) => *parse_err = Some(e),
            }
        }
        "LANE_DIFF" => {
            let parsed = (|| -> Result<BusTuneLaneSpec, String> {
                if cols.len() < 25 {
                    return Err("LANE_DIFF requires 25 tab columns".to_string());
                }
                let max_unc = parse_f64_fin(Some(cols[24]), "ld.max_uncoupled")?;
                Ok(BusTuneLaneSpec {
                    lane_id: cols[1].to_string(),
                    tune_layer: parse_i32(Some(cols[5]), "ld.layer")?,
                    ref_plane_id: parse_i32(Some(cols[6]), "ld.ref_plane")?,
                    width_nm: parse_i64(Some(cols[7]), "ld.width")?,
                    self_gap_nm: parse_i64(Some(cols[8]), "ld.self_gap")?,
                    miter_nm: parse_i64(Some(cols[9]), "ld.miter")?,
                    step_nm: parse_i64(Some(cols[10]), "ld.step")?,
                    height_step_nm: parse_i64(Some(cols[11]), "ld.h_step")?,
                    kind: BusLaneTuneKind::DiffPair {
                        pair_name: cols[2].to_string(),
                        pos_net: cols[3].to_string(),
                        neg_net: cols[4].to_string(),
                        pos_start: PointNm {
                            x_nm: parse_i64(Some(cols[12]), "ld.psx")?,
                            y_nm: parse_i64(Some(cols[13]), "ld.psy")?,
                        },
                        pos_end: PointNm {
                            x_nm: parse_i64(Some(cols[14]), "ld.pex")?,
                            y_nm: parse_i64(Some(cols[15]), "ld.pey")?,
                        },
                        neg_start: PointNm {
                            x_nm: parse_i64(Some(cols[16]), "ld.nsx")?,
                            y_nm: parse_i64(Some(cols[17]), "ld.nsy")?,
                        },
                        neg_end: PointNm {
                            x_nm: parse_i64(Some(cols[18]), "ld.nex")?,
                            y_nm: parse_i64(Some(cols[19]), "ld.ney")?,
                        },
                        pos_fixed_runs: Vec::new(),
                        neg_fixed_runs: Vec::new(),
                        pos_fixed_vias: Vec::new(),
                        neg_fixed_vias: Vec::new(),
                        max_intra_skew_fs: parse_i128(Some(cols[20]), "ld.max_skew")?,
                        min_edge_gap_mm: parse_f64_fin(Some(cols[21]), "ld.min_gap")?,
                        max_edge_gap_mm: parse_f64_fin(Some(cols[22]), "ld.max_gap")?,
                        min_parallel_ratio: parse_f64_fin(Some(cols[23]), "ld.min_par")?,
                        max_uncoupled_span_mm: if max_unc > 0.0 { Some(max_unc) } else { None },
                    },
                })
            })();
            match parsed {
                Ok(l) => lanes.push(l),
                Err(e) => *parse_err = Some(e),
            }
        }
        "FIXED_RUN" => {
            let parsed = (|| -> Result<(String, String, FixedCopperRun), String> {
                if cols.len() < 6 {
                    return Err("FIXED_RUN requires 6 tab columns".to_string());
                }
                Ok((
                    cols[1].to_string(),
                    cols[2].to_string(),
                    FixedCopperRun {
                        layer: parse_i32(Some(cols[3]), "fr.layer")?,
                        len_lo_nm: parse_i128(Some(cols[4]), "fr.len_lo")?,
                        len_hi_nm: parse_i128(Some(cols[5]), "fr.len_hi")?,
                    },
                ))
            })();
            match parsed {
                Ok((lid, leg, run)) => {
                    if let Some(l) = lanes.iter_mut().find(|l| l.lane_id == lid) {
                        match (&mut l.kind, leg.as_str()) {
                            (BusLaneTuneKind::Single { fixed_runs, .. }, "S") => fixed_runs.push(run),
                            (BusLaneTuneKind::DiffPair { pos_fixed_runs, .. }, "P") => pos_fixed_runs.push(run),
                            (BusLaneTuneKind::DiffPair { neg_fixed_runs, .. }, "N") => neg_fixed_runs.push(run),
                            _ => *parse_err = Some(format!("FIXED_RUN leg mismatch {lid}/{leg}")),
                        }
                    } else {
                        *parse_err = Some(format!("FIXED_RUN unknown lane {lid}"));
                    }
                }
                Err(e) => *parse_err = Some(e),
            }
        }
        "FIXED_VIA" => {
            let parsed = (|| -> Result<(String, String, FixedViaTransition), String> {
                if cols.len() < 6 {
                    return Err("FIXED_VIA requires 6 tab columns".to_string());
                }
                Ok((
                    cols[1].to_string(),
                    cols[2].to_string(),
                    FixedViaTransition {
                        from_layer: parse_i32(Some(cols[3]), "fv.from")?,
                        to_layer: parse_i32(Some(cols[4]), "fv.to")?,
                        unused_stub_nm: parse_i64(Some(cols[5]), "fv.stub")?,
                    },
                ))
            })();
            match parsed {
                Ok((lid, leg, via)) => {
                    if let Some(l) = lanes.iter_mut().find(|l| l.lane_id == lid) {
                        match (&mut l.kind, leg.as_str()) {
                            (BusLaneTuneKind::Single { fixed_vias, .. }, "S") => fixed_vias.push(via),
                            (BusLaneTuneKind::DiffPair { pos_fixed_vias, .. }, "P") => pos_fixed_vias.push(via),
                            (BusLaneTuneKind::DiffPair { neg_fixed_vias, .. }, "N") => neg_fixed_vias.push(via),
                            _ => *parse_err = Some(format!("FIXED_VIA leg mismatch {lid}/{leg}")),
                        }
                    } else {
                        *parse_err = Some(format!("FIXED_VIA unknown lane {lid}"));
                    }
                }
                Err(e) => *parse_err = Some(e),
            }
        }
        other => *parse_err = Some(format!("unknown TUNE_BUS directive: {other}")),
    }
}

pub(crate) fn finish_tune_bus<W: Write>(frame: TuneBusFrame, out: &mut W) {
    let TuneBusFrame {
    group_name,
    inter_lane_clearance_nm,
    obstacle_clearance_nm,
    max_candidates_per_lane,
    stackup,
    target,
    regions,
    lanes,
    parse_err,
    } = frame;
    let result = if let Some(err) = parse_err {
        Err(err)
    } else if let Some(tgt) = target {
        tune_bus_delay_group(&BusDelayTuneRequest {
            group_name,
            stackup,
            target: tgt,
            inter_lane_clearance_nm,
            obstacle_clearance_nm,
            lanes,
            regions,
            max_candidates_per_lane,
        })
        .map_err(|e| format!("{e:?}"))
    } else {
        Err("missing TARGET in TUNE_BUS".to_string())
    };
    match result {
        Ok(res) => {
            let _ = writeln!(
                out,
                "OK_TUNE_BUS {} {} {} {} {}",
                res.lanes.len(),
                res.slot_plan.target_delay_fs,
                res.slot_plan.tol_fs,
                res.max_group_skew_fs,
                res.slot_plan.peak_utilization_permille
            );
            for alloc in &res.slot_plan.allocations {
                let (mode_tag, arg, guard) = match alloc.split_mode {
                    CavitySplitMode::Exclusive { owner_lane } => {
                        ("exclusive", owner_lane as i64, 0i64)
                    }
                    CavitySplitMode::TransverseYFence { fence_y_nm, guard_nm } => {
                        ("y_fence", fence_y_nm, guard_nm)
                    }
                    CavitySplitMode::LongitudinalXFence { cut_x_nm, guard_nm } => {
                        ("x_fence", cut_x_nm, guard_nm)
                    }
                };
                let _ = writeln!(
                    out,
                    "SLOT\t{}\t{}\t{}\t{}\t{}",
                    alloc.region_id, mode_tag, arg, guard, alloc.capacity_fs
                );
            }
            for l in &res.lanes {
                let neg_len = l.neg_points.as_ref().map_or(0, |v| v.len());
                let _ = writeln!(
                    out,
                    "LANE_OUT\t{}\t{}\t{}\t{}\t{}\t{}",
                    sanitize_field(&l.lane_id),
                    l.achieved_delay.lo_fs,
                    l.achieved_delay.hi_fs,
                    l.bumps_placed,
                    l.pos_points.len(),
                    neg_len
                );
                for pt in &l.pos_points {
                    let _ = writeln!(
                        out,
                        "POS_PT\t{}\t{}\t{}",
                        sanitize_field(&l.lane_id),
                        pt.x_nm,
                        pt.y_nm
                    );
                }
                if let Some(ref negs) = l.neg_points {
                    for pt in negs {
                        let _ = writeln!(
                            out,
                            "NEG_PT\t{}\t{}\t{}",
                            sanitize_field(&l.lane_id),
                            pt.x_nm,
                            pt.y_nm
                        );
                    }
                }
            }
            let _ = writeln!(out, "END");
        }
        Err(msg) => {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
        }
    }
}
