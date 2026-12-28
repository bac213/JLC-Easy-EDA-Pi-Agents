use super::bus_plan::{
    plan_bus_slot_budgets, BusDelayTuneRequest, BusDelayTuneResult, BusLaneTuneKind,
    TunedBusLaneOutput,
};
use super::geometry::{polyline_length_bounds_nm, polyline_to_traces};
use super::span_tune::{tune_diff_pair_span, tune_single_span};
use super::stackup::{compute_route_delay_fs, DelayBoundsFs, FixedCopperRun, TuneRejectV2};
use super::types::{DiffTuneRequest, SingleTuneRequest, TuneReject};
use crate::pathfinder::{check_segment_pair_violation_2x, TracePrimitive};

/// Independent defense-in-depth `2×nm` spatial check across all tuned lanes in the group.
pub fn verify_group_copper_2x(
    lanes: &[TunedBusLaneOutput],
    req: &BusDelayTuneRequest,
) -> Result<(), TuneRejectV2> {
    if lanes.len() != req.lanes.len() {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
            "output lane count mismatch".into(),
        )));
    }
    let mut per_lane_traces: Vec<Vec<TracePrimitive>> = Vec::with_capacity(lanes.len());
    for (idx, out) in lanes.iter().enumerate() {
        let spec = &req.lanes[idx];
        let tag = format!("__GROUP_LANE_{idx}");
        let mut trs = polyline_to_traces(&out.pos_points, &tag, spec.tune_layer, spec.width_nm);
        if let Some(ref neg) = out.neg_points {
            trs.extend(polyline_to_traces(neg, &tag, spec.tune_layer, spec.width_nm));
        }
        per_lane_traces.push(trs);
    }

    for i in 0..per_lane_traces.len() {
        for j in (i + 1)..per_lane_traces.len() {
            if req.lanes[i].tune_layer != req.lanes[j].tune_layer {
                continue;
            }
            for ta in &per_lane_traces[i] {
                for tb in &per_lane_traces[j] {
                    if let Some((_, center_dist_nm, _)) =
                        check_segment_pair_violation_2x(ta, tb, req.inter_lane_clearance_nm)
                    {
                        let min_gap_nm =
                            (center_dist_nm - (ta.width_nm + tb.width_nm) / 2).max(0);
                        return Err(TuneRejectV2::CrossLaneClearanceViolation {
                            lane_a: req.lanes[i].lane_id.clone(),
                            lane_b: req.lanes[j].lane_id.clone(),
                            min_gap_nm,
                            required_gap_nm: req.inter_lane_clearance_nm,
                        });
                    }
                }
            }
        }
    }
    Ok(())
}

/// Stage 2: Execute per-lane obstacle-aware tuning inside exclusive zones + final cross-lane 2×nm verification.
pub fn tune_bus_delay_group(req: &BusDelayTuneRequest) -> Result<BusDelayTuneResult, TuneRejectV2> {
    let slot_plan = plan_bus_slot_budgets(req)?;
    let target_fs = slot_plan.target_delay_fs;
    let tol_fs = slot_plan.tol_fs;
    let max_cands = req.max_candidates_per_lane.max(2000);
    let mut outputs = Vec::with_capacity(req.lanes.len());

    for (j, lane) in req.lanes.iter().enumerate() {
        let entry = req
            .stackup
            .layers
            .get(&lane.tune_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
        let zone = &slot_plan.exclusive_zones[j];
        let rate_mid = i128::from((entry.delay_lo_fs_per_mm + entry.delay_hi_fs_per_mm) / 2).max(1);
        let rate_hi = i128::from(entry.delay_hi_fs_per_mm.max(1));

        match &lane.kind {
            BusLaneTuneKind::Single {
                net,
                start,
                end,
                fixed_runs,
                fixed_vias,
            } => {
                let fixed_delay = compute_route_delay_fs(fixed_runs, fixed_vias, &req.stackup)?;
                let fixed_mid = (fixed_delay.lo_fs + fixed_delay.hi_fs) / 2;
                let fixed_half_err = (fixed_delay.hi_fs - fixed_delay.lo_fs + 1) / 2;
                let need_span_fs = (target_fs - fixed_mid).max(0);
                let target_span_nm = ((need_span_fs * 1_000_000) / rate_mid) as i64;
                let eff_tol_fs = (tol_fs - fixed_half_err).max(0);
                let tol_span_nm = ((eff_tol_fs * 1_000_000) / rate_hi) as i64;

                let res = tune_single_span(&SingleTuneRequest {
                    net: net.clone(),
                    start: *start,
                    end: *end,
                    fixed_tail_len_nm: 0,
                    target_len_nm: target_span_nm,
                    tol_nm: tol_span_nm,
                    zone: zone.clone(),
                    max_candidates: max_cands,
                })
                .map_err(TuneRejectV2::Base)?;

                let (sl, sh) = polyline_length_bounds_nm(&res.points);
                let mut all_runs = Vec::with_capacity(fixed_runs.len() + 1);
                all_runs.push(FixedCopperRun {
                    layer: lane.tune_layer,
                    len_lo_nm: sl,
                    len_hi_nm: sh,
                });
                all_runs.extend_from_slice(fixed_runs);
                let achieved = compute_route_delay_fs(&all_runs, fixed_vias, &req.stackup)?;
                if achieved.lo_fs < target_fs - tol_fs || achieved.hi_fs > target_fs + tol_fs {
                    return Err(TuneRejectV2::Base(TuneReject::NoFit));
                }
                outputs.push(TunedBusLaneOutput {
                    lane_id: lane.lane_id.clone(),
                    pos_points: res.points,
                    neg_points: None,
                    achieved_delay: achieved,
                    bumps_placed: res.bumps_placed,
                    diff_audit: None,
                });
            }
            BusLaneTuneKind::DiffPair {
                pair_name,
                pos_net,
                neg_net,
                pos_start,
                pos_end,
                neg_start,
                neg_end,
                pos_fixed_runs,
                neg_fixed_runs,
                pos_fixed_vias,
                neg_fixed_vias,
                max_intra_skew_fs,
                min_edge_gap_mm,
                max_edge_gap_mm,
                min_parallel_ratio,
                max_uncoupled_span_mm,
            } => {
                let p_fix = compute_route_delay_fs(pos_fixed_runs, pos_fixed_vias, &req.stackup)?;
                let n_fix = compute_route_delay_fs(neg_fixed_runs, neg_fixed_vias, &req.stackup)?;
                let intra_skew = (p_fix.hi_fs - n_fix.lo_fs)
                    .abs()
                    .max((n_fix.hi_fs - p_fix.lo_fs).abs());
                if intra_skew > *max_intra_skew_fs {
                    return Err(TuneRejectV2::IntraPairSkewExceeded {
                        lane_id: lane.lane_id.clone(),
                        skew_fs: intra_skew,
                        max_skew_fs: *max_intra_skew_fs,
                    });
                }

                let p_fix_eq_nm = (((p_fix.lo_fs + p_fix.hi_fs) / 2) * 1_000_000 / rate_mid) as i64;
                let n_fix_eq_nm = (((n_fix.lo_fs + n_fix.hi_fs) / 2) * 1_000_000 / rate_mid) as i64;
                let target_eq_nm = ((target_fs * 1_000_000) / rate_mid) as i64;
                let tol_eq_nm = ((tol_fs * 1_000_000) / rate_hi) as i64;
                let max_skew_mm = ((*max_intra_skew_fs as f64) / (rate_mid as f64)).max(0.01);

                let res = tune_diff_pair_span(&DiffTuneRequest {
                    pair_name: pair_name.clone(),
                    pos_net: pos_net.clone(),
                    neg_net: neg_net.clone(),
                    pos_start: *pos_start,
                    pos_end: *pos_end,
                    neg_start: *neg_start,
                    neg_end: *neg_end,
                    pos_fixed_tail_nm: p_fix_eq_nm,
                    neg_fixed_tail_nm: n_fix_eq_nm,
                    target_len_nm: target_eq_nm,
                    tol_nm: tol_eq_nm,
                    max_skew_mm,
                    min_edge_gap_mm: *min_edge_gap_mm,
                    max_edge_gap_mm: *max_edge_gap_mm,
                    min_parallel_ratio: *min_parallel_ratio,
                    max_uncoupled_span_mm: *max_uncoupled_span_mm,
                    zone: zone.clone(),
                    max_candidates: max_cands,
                })
                .map_err(TuneRejectV2::Base)?;

                let (pl, ph) = polyline_length_bounds_nm(&res.pos_points);
                let (nl, nh) = polyline_length_bounds_nm(&res.neg_points);
                let mut pr = Vec::with_capacity(pos_fixed_runs.len() + 1);
                pr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: pl, len_hi_nm: ph });
                pr.extend_from_slice(pos_fixed_runs);
                let mut nr = Vec::with_capacity(neg_fixed_runs.len() + 1);
                nr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: nl, len_hi_nm: nh });
                nr.extend_from_slice(neg_fixed_runs);
                let pd = compute_route_delay_fs(&pr, pos_fixed_vias, &req.stackup)?;
                let nd = compute_route_delay_fs(&nr, neg_fixed_vias, &req.stackup)?;

                let final_intra = (pd.hi_fs - nd.lo_fs).abs().max((nd.hi_fs - pd.lo_fs).abs());
                if final_intra > *max_intra_skew_fs {
                    return Err(TuneRejectV2::IntraPairSkewExceeded {
                        lane_id: lane.lane_id.clone(),
                        skew_fs: final_intra,
                        max_skew_fs: *max_intra_skew_fs,
                    });
                }
                let achieved = DelayBoundsFs {
                    lo_fs: pd.lo_fs.min(nd.lo_fs),
                    hi_fs: pd.hi_fs.max(nd.hi_fs),
                };
                if achieved.lo_fs < target_fs - tol_fs || achieved.hi_fs > target_fs + tol_fs {
                    return Err(TuneRejectV2::Base(TuneReject::NoFit));
                }
                outputs.push(TunedBusLaneOutput {
                    lane_id: lane.lane_id.clone(),
                    pos_points: res.pos_points,
                    neg_points: Some(res.neg_points),
                    achieved_delay: achieved,
                    bumps_placed: res.bumps_placed,
                    diff_audit: Some(res.after_audit),
                });
            }
        }
    }

    verify_group_copper_2x(&outputs, req)?;
    let min_lo = outputs.iter().map(|o| o.achieved_delay.lo_fs).min().unwrap_or(0);
    let max_hi = outputs.iter().map(|o| o.achieved_delay.hi_fs).max().unwrap_or(0);
    Ok(BusDelayTuneResult {
        slot_plan,
        lanes: outputs,
        max_group_skew_fs: (max_hi - min_lo).max(0),
    })
}
