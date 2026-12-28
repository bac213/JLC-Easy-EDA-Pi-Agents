use super::span_tune::build_horizontal_single_bump;
use super::*;
use crate::{BoundsNm, PointNm};
use std::collections::BTreeMap;


fn default_zone(obstacles: Vec<BoundsNm>) -> TuningZone {
    TuningZone {
        bounds: BoundsNm {
            min_x_nm: 0,
            min_y_nm: -6_000_000,
            max_x_nm: 12_000_000,
            max_y_nm: 6_000_000,
        },
        layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        obstacles,
    }
}

#[test]
fn single_net_serpentine_hits_target_band_cleanly() {
    let req = SingleTuneRequest {
        net: "CLK".into(),
        start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        end: PointNm { x_nm: 11_000_000, y_nm: 0 }, // 10mm base
        fixed_tail_len_nm: 0,
        target_len_nm: 14_000_000, // need +4.0mm
        tol_nm: 150_000,
        zone: default_zone(vec![]),
        max_candidates: 4000,
    };
    let res = tune_single_span(&req).expect("should find legal serpentine");
    assert!(res.bumps_placed >= 1);
    assert!(res.total_len_lo_nm >= 13_850_000 && res.total_len_hi_nm <= 14_150_000);
    assert!(verify_polyline_geometry_2x(&res.points, &req.zone).is_ok());
}

#[test]
fn non_monotonic_island_cavity_vaults_around_blocking_island() {
    // Place an isolated island obstacle centered at x=[4.5..7.5mm], y=[1.0..2.0mm], plus block bottom side (-y)!
    // A bump of medium height h=1.5mm collides with the island; a taller bump h=3.2mm + wider span vaults cleanly around it!
    let island = BoundsNm {
        min_x_nm: 4_800_000,
        min_y_nm: 1_000_000,
        max_x_nm: 7_200_000,
        max_y_nm: 2_000_000,
    };
    let bottom_wall = BoundsNm {
        min_x_nm: 0,
        min_y_nm: -6_000_000,
        max_x_nm: 12_000_000,
        max_y_nm: -400_000,
    };
    let req = SingleTuneRequest {
        net: "DQ0".into(),
        start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        end: PointNm { x_nm: 11_000_000, y_nm: 0 }, // 10mm base
        fixed_tail_len_nm: 0,
        target_len_nm: 16_000_000, // needs ~3.2mm bump vaulting above y=2.0mm island!
        tol_nm: 250_000,
        zone: default_zone(vec![island, bottom_wall]),
        max_candidates: 12_000,
    };
    let res = tune_single_span(&req).expect("non-monotonic scan MUST vault around isolated island!");
    assert!(verify_polyline_geometry_2x(&res.points, &req.zone).is_ok());
    assert!(res.points.iter().any(|p| p.y_nm > 2_200_000));
}

#[test]
fn self_pinch_verifier_catches_tight_u_fold_and_accepts_legal_miter() {
    let z = default_zone(vec![]);
    // Tight U-turn with 250um centerline spacing (< 200um width + 200um self_gap = 400um required!) -> MUST reject!
    let pinched = vec![
        PointNm { x_nm: 1_000_000, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 2_000_000 },
        PointNm { x_nm: 4_250_000, y_nm: 2_000_000 },
        PointNm { x_nm: 4_250_000, y_nm: 0 },
        PointNm { x_nm: 10_000_000, y_nm: 0 },
    ];
    assert_eq!(verify_polyline_geometry_2x(&pinched, &z), Err(TuneReject::SelfPinchViolation));

    // Legal 45-degree mitered bump -> MUST pass!
    let legal = build_horizontal_single_bump(1_000_000, 11_000_000, 0, 4_000_000, 6_000_000, 2_000_000, 1, 150_000).unwrap();
    assert!(verify_polyline_geometry_2x(&legal, &z).is_ok());
}

#[test]
fn diff_pair_concentric_miter_matches_target_with_zero_skew_and_high_coupling() {
    // Two coupled 10mm tracks at y=0 and y=0.4mm (edge gap = 0.2mm, width = 0.2mm).
    // Tune both synchronously to 13.6mm (±0.15mm) -> concentric 45° miters keep ΔL == 0 and coupling >= 0.90!
    let req = DiffTuneRequest {
        pair_name: "USB_DP_DM".into(),
        pos_net: "USB_P".into(),
        neg_net: "USB_N".into(),
        pos_start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        pos_end: PointNm { x_nm: 11_000_000, y_nm: 0 },
        neg_start: PointNm { x_nm: 1_000_000, y_nm: 400_000 },
        neg_end: PointNm { x_nm: 11_000_000, y_nm: 400_000 },
        pos_fixed_tail_nm: 0,
        neg_fixed_tail_nm: 0,
        target_len_nm: 13_600_000,
        tol_nm: 150_000,
        max_skew_mm: 0.05,
        min_edge_gap_mm: 0.15,
        max_edge_gap_mm: 0.25,
        min_parallel_ratio: 0.90,
        max_uncoupled_span_mm: Some(1.0),
        zone: default_zone(vec![]),
        max_candidates: 6000,
    };
    let res = tune_diff_pair_span(&req).expect("concentric miter diff pair tuning MUST succeed!");
    assert!(res.after_audit.commit_ready);
    assert!(res.after_audit.delta_len_mm < 0.005, "concentric miters must yield ~0 skew, got {}", res.after_audit.delta_len_mm);
    assert!(res.after_audit.parallel_ratio >= 0.90, "expected >=0.90 coupling, got {}", res.after_audit.parallel_ratio);
    assert!(res.pos_len_bounds_nm.0 >= 13_450_000 && res.pos_len_bounds_nm.1 <= 13_750_000);
    assert!(res.neg_len_bounds_nm.0 >= 13_450_000 && res.neg_len_bounds_nm.1 <= 13_750_000);
}

#[test]
fn over_target_and_blocked_zone_fail_closed_atomically() {
    // 1) Already over target
    let over = SingleTuneRequest {
        net: "N1".into(),
        start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        end: PointNm { x_nm: 11_000_000, y_nm: 0 },
        fixed_tail_len_nm: 0,
        target_len_nm: 8_000_000,
        tol_nm: 100_000,
        zone: default_zone(vec![]),
        max_candidates: 1000,
    };
    assert_eq!(tune_single_span(&over).unwrap_err(), TuneReject::AlreadyOverTarget);

    // 2) Both sides completely walled off -> NoFit
    let walls = vec![
        BoundsNm { min_x_nm: 0, min_y_nm: 300_000, max_x_nm: 12_000_000, max_y_nm: 6_000_000 },
        BoundsNm { min_x_nm: 0, min_y_nm: -6_000_000, max_x_nm: 12_000_000, max_y_nm: -300_000 },
    ];
    let blocked = SingleTuneRequest {
        net: "N2".into(),
        start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        end: PointNm { x_nm: 11_000_000, y_nm: 0 },
        fixed_tail_len_nm: 0,
        target_len_nm: 14_000_000,
        tol_nm: 100_000,
        zone: default_zone(walls),
        max_candidates: 20_000,
    };
    assert_eq!(tune_single_span(&blocked).unwrap_err(), TuneReject::NoFit);
}

#[test]
fn opposite_side_split_cavities_succeed_instead_of_false_nofit() {
    // Exact Wave-4 Stream 5 counterexample: upper cavity open only at x=[2.4, 3.7] mm,
    // lower cavity open only at x=[7.4, 8.7] mm; target 15.297056 +/- 0.005 mm.
    let obstacles = vec![
        BoundsNm { min_x_nm: 0, min_y_nm: 400_000, max_x_nm: 2_400_000, max_y_nm: 2_000_000 },
        BoundsNm { min_x_nm: 3_700_000, min_y_nm: 400_000, max_x_nm: 12_000_000, max_y_nm: 2_000_000 },
        BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 7_400_000, max_y_nm: -400_000 },
        BoundsNm { min_x_nm: 8_700_000, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: -400_000 },
    ];
    let zone = TuningZone {
        bounds: BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: 2_000_000 },
        layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        obstacles,
    };
    let req = SingleTuneRequest {
        net: "SPLIT_CAV".into(),
        start: PointNm { x_nm: 1_000_000, y_nm: 0 },
        end: PointNm { x_nm: 11_000_000, y_nm: 0 },
        fixed_tail_len_nm: 0,
        target_len_nm: 15_297_056,
        tol_nm: 5_000,
        zone: zone.clone(),
        max_candidates: 50_000,
    };
    let res = tune_single_span(&req).expect("opposite-side split cavities MUST find legal dual-U solution!");
    assert_eq!(res.bumps_placed, 2);
    assert!(res.total_len_lo_nm >= 15_292_056 && res.total_len_hi_nm <= 15_302_056);
    assert!(res.points.iter().any(|p| p.y_nm > 1_000_000), "must use upper cavity");
    assert!(res.points.iter().any(|p| p.y_nm < -1_000_000), "must use lower cavity");
    assert!(verify_polyline_geometry_2x(&res.points, &zone).is_ok());
}

fn fr4_4layer_stackup() -> LayerStackupTiming {
    // 4-layer FR-4 calibrated timing table matching kitty.md §4.1 & §5.5:
    // L1/L4 outer microstrip = 5_873 fs/mm; L2/L3 inner stripline = 6_836 fs/mm;
    // L1->L2 z_span = 800_000 nm @ 9_500 fs/mm + 6_250 fs pad cap = 13_850 fs per via.
    let mut layers = BTreeMap::new();
    for &(id, kind, slow, z) in &[
        (1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0i64),
        (2, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 800_000),
        (3, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_200_000),
        (4, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000),
    ] {
        layers.insert(
            id,
            LayerTimingEntry {
                layer_id: id,
                kind,
                delay_lo_fs_per_mm: slow,
                delay_hi_fs_per_mm: slow,
                z_elevation_nm: z,
            },
        );
    }
    LayerStackupTiming {
        layers,
        via_model: ViaDelayModel::default(),
    }
}

fn build_three_lane_blocked_top_request(
    stackup: LayerStackupTiming,
    target_fs: i128,
    tol_fs: i128,
) -> BusDelayTuneRequest {
    let mk_lane = |id: &str, y: i64| BusTuneLaneSpec {
        lane_id: id.into(),
        tune_layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        kind: BusLaneTuneKind::Single {
            net: id.into(),
            start: PointNm { x_nm: 1_000_000, y_nm: y },
            end: PointNm { x_nm: 11_000_000, y_nm: y },
            fixed_runs: vec![],
            fixed_vias: vec![],
        },
    };
    BusDelayTuneRequest {
        group_name: "DDR3_BYTE0".into(),
        stackup,
        target: TargetDelaySpec::ExplicitFs { target_fs, tol_fs },
        inter_lane_clearance_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        lanes: vec![
            mk_lane("DQ0", 0),
            mk_lane("DQ1", 1_400_000),
            mk_lane("DQ2", 2_800_000),
        ],
        regions: vec![
            SharedCavityRegion {
                region_id: 0,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: -1_400_000, max_x_nm: 12_000_000, max_y_nm: 0 },
                static_obstacles: vec![],
                neighbor_lanes: vec![0],
            },
            SharedCavityRegion {
                region_id: 1,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 1_400_000 },
                static_obstacles: vec![],
                neighbor_lanes: vec![0, 1],
            },
            SharedCavityRegion {
                region_id: 2,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 1_400_000, max_x_nm: 12_000_000, max_y_nm: 2_800_000 },
                static_obstacles: vec![],
                neighbor_lanes: vec![1, 2],
            },
            SharedCavityRegion {
                region_id: 3,
                layer: 1,
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 2_800_000, max_x_nm: 12_000_000, max_y_nm: 4_200_000 },
                static_obstacles: vec![BoundsNm {
                    min_x_nm: 0,
                    min_y_nm: 3_100_000,
                    max_x_nm: 12_000_000,
                    max_y_nm: 5_000_000,
                }],
                neighbor_lanes: vec![2],
            },
        ],
        max_candidates_per_lane: 8_000,
    }
}

fn build_microstrip_vs_stripline_request(stackup: LayerStackupTiming) -> BusDelayTuneRequest {
    // DQ_MICRO: 10mm tunable span on L1 + 20mm fixed L1 = 30mm microstrip (176,190 fs)
    // DQ_STRIP: 10mm tunable span on L1 + 20mm fixed L2 stripline + 2 vias (L1->L2, L2->L1) = 223,150 fs
    let dq_micro = BusTuneLaneSpec {
        lane_id: "DQ_MICRO".into(),
        tune_layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        kind: BusLaneTuneKind::Single {
            net: "DQ_MICRO".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 0 },
            end: PointNm { x_nm: 11_000_000, y_nm: 0 },
            fixed_runs: vec![FixedCopperRun {
                layer: 1,
                len_lo_nm: 20_000_000,
                len_hi_nm: 20_000_000,
            }],
            fixed_vias: vec![],
        },
    };
    let dq_strip = BusTuneLaneSpec {
        lane_id: "DQ_STRIP".into(),
        tune_layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        kind: BusLaneTuneKind::Single {
            net: "DQ_STRIP".into(),
            start: PointNm { x_nm: 1_000_000, y_nm: 3_000_000 },
            end: PointNm { x_nm: 11_000_000, y_nm: 3_000_000 },
            fixed_runs: vec![FixedCopperRun {
                layer: 2,
                len_lo_nm: 20_000_000,
                len_hi_nm: 20_000_000,
            }],
            fixed_vias: vec![
                FixedViaTransition { from_layer: 1, to_layer: 2, unused_stub_nm: 0 },
                FixedViaTransition { from_layer: 2, to_layer: 1, unused_stub_nm: 0 },
            ],
        },
    };
    BusDelayTuneRequest {
        group_name: "CROSS_LAYER_SKEW".into(),
        stackup,
        target: TargetDelaySpec::AutoSlowestLane { headroom_fs: 0, tol_fs: 1_500 },
        inter_lane_clearance_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        lanes: vec![dq_micro, dq_strip],
        regions: vec![SharedCavityRegion {
            region_id: 0,
            layer: 1,
            bounds: BoundsNm { min_x_nm: 0, min_y_nm: -2_000_000, max_x_nm: 12_000_000, max_y_nm: 0 },
            static_obstacles: vec![],
            neighbor_lanes: vec![0],
        }],
        max_candidates_per_lane: 8_000,
    }
}

#[test]
fn golden_5_collaborative_slot_budget_and_cross_layer_delay_compensation() {
    // 5A: 3-lane greedy-starvation counterexample solved by Max-Flow slot partitioning
    let stackup = fr4_4layer_stackup();
    let req_5a = build_three_lane_blocked_top_request(stackup.clone(), 107_130, 1_000);
    let res_5a = tune_bus_delay_group(&req_5a).expect("Max-Flow slot partitioning MUST rescue DQ2");
    assert_eq!(res_5a.lanes.len(), 3);
    for l in &res_5a.lanes {
        assert_eq!(l.bumps_placed, 5, "lane {} bumps", l.lane_id);
        assert!(
            l.achieved_delay.lo_fs >= 106_130 && l.achieved_delay.hi_fs <= 108_130,
            "lane {} delay {:?}",
            l.lane_id,
            l.achieved_delay
        );
    }
    assert!(res_5a.max_group_skew_fs <= 2_000);
    assert!(verify_group_copper_2x(&res_5a.lanes, &req_5a).is_ok());

    // 5B: 30mm microstrip vs (10mm microstrip + 20mm stripline + 2 vias) -> 46.960 ps hidden skew
    let req_5b = build_microstrip_vs_stripline_request(stackup);
    let plan_5b = plan_bus_slot_budgets(&req_5b).expect("delay compensation plan MUST succeed");
    assert_eq!(plan_5b.target_delay_fs, 223_150);
    assert!(
        (plan_5b.required_ext_nm[0] - 7_995_913).abs() <= 2_000,
        "got required_ext_nm={}",
        plan_5b.required_ext_nm[0]
    );
    assert_eq!(plan_5b.required_ext_nm[1], 0);

    // Fail-closed on unknown layer 99
    let mut bad = req_5b;
    if let BusLaneTuneKind::Single { ref mut fixed_runs, .. } = bad.lanes[0].kind {
        fixed_runs[0].layer = 99;
    }
    assert_eq!(plan_bus_slot_budgets(&bad).unwrap_err(), TuneRejectV2::MissingStackupLayer(99));
}

#[test]
fn golden_6_jlcpcb_stackup_presets_overrides_hall_mincut_fences_and_msdtw() {
    // 1) Pure-integer er_eff_milli -> fs/mm bounds
    assert_eq!(delay_fs_per_mm_bounds_from_er_milli(3_100), (5_873, 5_874));
    assert_eq!(delay_fs_per_mm_bounds_from_er_milli(4_200), (6_836, 6_837));

    // 2) Built-in JLCPCB 2/4/6-layer FR-4 presets + caller override + ViaStubExcessive fail-closed
    let s2 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4TwoLayer16mm);
    assert_eq!(s2.layers.len(), 2);
    assert_eq!(s2.layers[&1].delay_lo_fs_per_mm, 5_873);

    let s4 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4FourLayerJlc04161h7628);
    assert_eq!(s4.layers.len(), 4);
    assert_eq!(s4.layers[&15].delay_lo_fs_per_mm, 6_836);

    let s6 = LayerStackupTiming::jlcpcb_preset(JlcpcbStackupPreset::Fr4SixLayerJlc06161h3313)
        .with_er_override(16, LayerPropagationKind::DualStripline, 3_800, 535_000)
        .with_via_model(ViaDelayModel { max_stub_nm: 381_000, ..ViaDelayModel::default() });
    assert_eq!(s6.layers.len(), 6);
    assert_eq!(s6.layers[&16].delay_lo_fs_per_mm, delay_fs_per_mm_bounds_from_er_milli(3_800).0);
    let stub_err = compute_route_delay_fs(
        &[],
        &[FixedViaTransition { from_layer: 1, to_layer: 15, unused_stub_nm: 600_000 }],
        &s6,
    )
    .unwrap_err();
    assert!(matches!(stub_err, TuneRejectV2::ViaStubExcessive { .. }));

    // 3) Hall Min-Cut infeasibility certificate when total demand exceeds cavity capacity
    let over_req = build_three_lane_blocked_top_request(fr4_4layer_stackup(), 160_000, 1_000);
    match plan_bus_slot_budgets(&over_req).unwrap_err() {
        TuneRejectV2::SlotBudgetInfeasible {
            deficient_lanes,
            saturated_regions,
            total_deficit_fs,
        } => {
            assert!(!deficient_lanes.is_empty());
            assert!(!saturated_regions.is_empty());
            assert!(total_deficit_fs > 0);
        }
        other => panic!("expected SlotBudgetInfeasible, got {other:?}"),
    }

    // 4) Pure-integer MSDTW filters out an uncoupled outlier bump (> sqrt(2)*r) and yields clean centerline
    let pos = vec![
        PointNm { x_nm: 0, y_nm: 0 },
        PointNm { x_nm: 1_000_000, y_nm: 0 },
        PointNm { x_nm: 1_500_000, y_nm: -900_000 }, // decoupled phase jog outlier
        PointNm { x_nm: 2_000_000, y_nm: 0 },
    ];
    let neg = vec![
        PointNm { x_nm: 0, y_nm: 400_000 },
        PointNm { x_nm: 1_000_000, y_nm: 400_000 },
        PointNm { x_nm: 2_000_000, y_nm: 400_000 },
    ];
    let msdtw = msdtw_match_diff_pair_centerline(&pos, &neg, &[450_000]);
    assert_eq!(msdtw.outlier_indices.0, vec![2], "outlier jog at idx 2 MUST be filtered");
    assert_eq!(msdtw.centerline_pts.len(), 3);
    assert_eq!(msdtw.centerline_pts[0], PointNm { x_nm: 0, y_nm: 200_000 });
    assert_eq!(msdtw.centerline_pts[2], PointNm { x_nm: 2_000_000, y_nm: 200_000 });
}

#[test]
fn golden_7_shared_cavity_transverse_y_and_longitudinal_x_fences_and_2x_verifier() {
    let stackup = fr4_4layer_stackup();
    let mk_lane = |id: &str, y: i64| BusTuneLaneSpec {
        lane_id: id.into(),
        tune_layer: 1,
        ref_plane_id: 2,
        width_nm: 200_000,
        self_gap_nm: 200_000,
        miter_nm: 150_000,
        step_nm: 250_000,
        height_step_nm: 100_000,
        kind: BusLaneTuneKind::Single {
            net: id.into(),
            start: PointNm { x_nm: 1_000_000, y_nm: y },
            end: PointNm { x_nm: 11_000_000, y_nm: y },
            fixed_runs: vec![],
            fixed_vias: vec![],
        },
    };

    // Case 1: Mode B (TransverseYFence) — wide single shared cavity between DQ0 (y=0) & DQ1 (y=3.0mm)
    let req_y = BusDelayTuneRequest {
        group_name: "Y_FENCE".into(),
        stackup: stackup.clone(),
        target: TargetDelaySpec::ExplicitFs { target_fs: 75_000, tol_fs: 1_500 },
        inter_lane_clearance_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        lanes: vec![mk_lane("DQ0", 0), mk_lane("DQ1", 3_000_000)],
        regions: vec![SharedCavityRegion {
            region_id: 0,
            layer: 1,
            bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 3_000_000 },
            static_obstacles: vec![],
            neighbor_lanes: vec![0, 1],
        }],
        max_candidates_per_lane: 8_000,
    };
    let res_y = tune_bus_delay_group(&req_y).expect("TransverseYFence MUST solve cleanly");
    assert!(matches!(
        res_y.slot_plan.allocations[0].split_mode,
        CavitySplitMode::TransverseYFence { .. }
    ));
    assert!(res_y.slot_plan.peak_utilization_permille < 1000);
    assert!(verify_group_copper_2x(&res_y.lanes, &req_y).is_ok());

    // Case 2: Mode C (LongitudinalXFence) — narrower shared cavity (y=0..1.2mm -> H_avail=0.8mm < 2*0.4mm+0.2mm)
    let req_x = BusDelayTuneRequest {
        group_name: "X_FENCE".into(),
        stackup,
        target: TargetDelaySpec::ExplicitFs { target_fs: 69_000, tol_fs: 1_500 },
        inter_lane_clearance_nm: 200_000,
        obstacle_clearance_nm: 150_000,
        lanes: vec![mk_lane("DQ0", 0), mk_lane("DQ1", 1_150_000)],
        regions: vec![SharedCavityRegion {
            region_id: 0,
            layer: 1,
            bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 12_000_000, max_y_nm: 1_150_000 },
            static_obstacles: vec![],
            neighbor_lanes: vec![0, 1],
        }],
        max_candidates_per_lane: 8_000,
    };
    let res_x = tune_bus_delay_group(&req_x).expect("LongitudinalXFence MUST solve cleanly");
    assert!(matches!(
        res_x.slot_plan.allocations[0].split_mode,
        CavitySplitMode::LongitudinalXFence { .. }
    ));
    assert!(verify_group_copper_2x(&res_x.lanes, &req_x).is_ok());

    // Case 3: verify_group_copper_2x MUST catch an injected cross-lane short/violation!
    let mut sabotaged = res_x.lanes.clone();
    sabotaged[0].pos_points = vec![
        PointNm { x_nm: 1_000_000, y_nm: 0 },
        PointNm { x_nm: 5_000_000, y_nm: 1_050_000 },
        PointNm { x_nm: 11_000_000, y_nm: 0 },
    ];
    assert!(matches!(
        verify_group_copper_2x(&sabotaged, &req_x),
        Err(TuneRejectV2::CrossLaneClearanceViolation { .. })
    ));
}
