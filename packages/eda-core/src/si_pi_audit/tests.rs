use super::*;

use crate::{BoundsNm, PointNm};

#[test]
fn golden_area2_and_parallel_pullup_match_paper9_fixtures() {
    // Paper 9 §5 golden check 1: coplanar rectangle (0,0)-(2,0)-(2,1)-(0,1) mm -> area2 == 4e12 nm^2 (2 mm^2)
    let rect = vec![
        PointNm { x_nm: 0, y_nm: 0 },
        PointNm { x_nm: 2_000_000, y_nm: 0 },
        PointNm { x_nm: 2_000_000, y_nm: 1_000_000 },
        PointNm { x_nm: 0, y_nm: 1_000_000 },
    ];
    assert_eq!(area2_nm2(&rect), Some(4_000_000_000_000u128));

    // Paper 9 §5 golden check 3: two 4.7 kOhm pull-ups in parallel == 2.35 kOhm
    let req = parallel_resistance_ohm(&[4700.0, 4700.0]).unwrap();
    assert!((req - 2350.0).abs() < 1e-6);
}

#[test]
fn r1_rc_flow_through_passes_daisy_chain_and_catches_t_branch_bypass() {
    // Clean flow-through: SRC(0) -> R1_in(1) -> R1_out(2) -> C1_sig(3) -> IC_pin(4)
    let good = RcFlowThroughSpec {
        rule_id: "R1_CODER".into(),
        node_names: vec!["SRC".into(), "R1.1".into(), "R1.2".into(), "C1.1".into(), "U1.3".into()],
        edges: vec![
            CopperEdge { u: 0, v: 1, length_nm: 1_000_000 },
            CopperEdge { u: 1, v: 2, length_nm: 500_000 },
            CopperEdge { u: 2, v: 3, length_nm: 800_000 },
            CopperEdge { u: 3, v: 4, length_nm: 700_000 },
        ],
        source_node: 0,
        sink_node: 4,
        mandatory_order: vec![1, 2, 3],
        has_complete_copper: true,
    };
    assert_eq!(audit_rc_flow_through(&good).status, Verdict::Pass);

    // Illegal T-branch bypass: R1.2(2) connects directly to U1.3(4), while C1.1(3) hangs on a stub!
    let mut t_branch = good.clone();
    t_branch.edges.push(CopperEdge { u: 2, v: 4, length_nm: 600_000 });
    let f = audit_rc_flow_through(&t_branch);
    assert_eq!(f.status, Verdict::Fail);
    assert!(f.witness.contains("bypass"), "must flag bypass witness: {}", f.witness);

    // Missing copper evidence must return Unknown, NEVER Pass
    let mut missing = good;
    missing.has_complete_copper = false;
    assert_eq!(audit_rc_flow_through(&missing).status, Verdict::Unknown);
}

#[test]
fn r2_decoupling_loop_rejects_figure8_self_intersection_and_missing_plane() {
    let good = DecouplingLoopSpec {
        rule_id: "R2_VDD".into(),
        ic_ref: "U1".into(),
        cap_ref: "C1".into(),
        loop_vertices: vec![
            Point3Nm { x_nm: 0, y_nm: 0, z_nm: 0 },
            Point3Nm { x_nm: 2_000_000, y_nm: 0, z_nm: 0 },
            Point3Nm { x_nm: 2_000_000, y_nm: 1_000_000, z_nm: 0 },
            Point3Nm { x_nm: 0, y_nm: 1_000_000, z_nm: 0 },
        ],
        max_loop_area_mm2: 3.0,
        has_reference_plane_geometry: true,
        has_continuous_return_copper: true,
    };
    let res = audit_decoupling_loop(&good);
    assert_eq!(res.status, Verdict::Pass);
    assert!((res.observed_hi.unwrap() - 2.0).abs() < 1e-6);

    // Figure-8 bow-tie loop has signed area == 0, but MUST be rejected as self-intersecting!
    let mut bowtie = good.clone();
    bowtie.loop_vertices = vec![
        Point3Nm { x_nm: 0, y_nm: 0, z_nm: 0 },
        Point3Nm { x_nm: 2_000_000, y_nm: 2_000_000, z_nm: 0 },
        Point3Nm { x_nm: 2_000_000, y_nm: 0, z_nm: 0 },
        Point3Nm { x_nm: 0, y_nm: 2_000_000, z_nm: 0 },
    ];
    assert_eq!(audit_decoupling_loop(&bowtie).status, Verdict::Fail);

    // Missing reference plane data -> Unknown (never Pass!)
    let mut no_plane = good;
    no_plane.has_reference_plane_geometry = false;
    assert_eq!(audit_decoupling_loop(&no_plane).status, Verdict::Unknown);
}

#[test]
fn r3_diff_pair_golden_60pct_coupling_and_catches_equal_length_uncoupled() {
    // Paper 9 §5 golden check 2: two 10mm equal-length traces, 6mm coupled within edge gap [0.1, 0.3] mm
    let spec = DiffPairAuditSpec {
        rule_id: "R3_USB".into(),
        pair_name: "USB_D".into(),
        pos_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 6_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        neg_segments: vec![
            // Coupled 6mm at y=0.4mm -> center gap 0.4mm - 0.2mm width = 0.2mm edge gap (inside [0.1, 0.3])
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            // Uncoupled 4mm split far away at y=3.0mm
            DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 3_000_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 3_000_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        pos_via_height_nm: 0,
        neg_via_height_nm: 0,
        pos_vias: vec![],
        neg_vias: vec![],
        max_skew_mm: 0.1,
        min_edge_gap_mm: 0.1,
        max_edge_gap_mm: 0.3,
        min_parallel_ratio: 0.80,
        cos_angle_min: 0.95,
        max_uncoupled_span_mm: None,
    };
    let res = audit_diff_pair(&spec);
    assert!(res.delta_len_mm < 1e-6);
    assert!((res.parallel_ratio - 0.60).abs() < 1e-6, "got ratio {}", res.parallel_ratio);
    assert!((res.max_uncoupled_span_mm - 4.0).abs() < 1e-6);
    // Equal length ΔL=0, yet parallel ratio 0.60 < 0.80 -> MUST Fail!
    assert_eq!(res.finding.status, Verdict::Fail);

    // Relax min_parallel_ratio to 0.60 -> arithmetic Pass, YET disconnected negative leg MUST block commit_ready!
    let mut spec_pass = spec;
    spec_pass.min_parallel_ratio = 0.60;
    let disconn_res = audit_diff_pair(&spec_pass);
    assert_eq!(disconn_res.finding.status, Verdict::Pass);
    assert!(!disconn_res.neg_continuous, "legacy disconnected fixture must flag neg_continuous=false");
    assert!(!disconn_res.commit_ready, "disconnected leg must NEVER be commit_ready!");

    // Continuous 6+4mm fixture (Codex Round 2 §4.3): pos (0,0)->(10,0), neg (0,0.4)->(6,0.4)->(6,4.4)
    let cont = DiffPairAuditSpec {
        rule_id: "R3_CONT".into(),
        pair_name: "USB_CONT".into(),
        pos_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        neg_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            DiffSegment { a: PointNm { x_nm: 6_000_000, y_nm: 400_000 }, b: PointNm { x_nm: 6_000_000, y_nm: 4_400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        pos_via_height_nm: 0,
        neg_via_height_nm: 0,
        pos_vias: vec![],
        neg_vias: vec![],
        max_skew_mm: 0.1,
        min_edge_gap_mm: 0.1,
        max_edge_gap_mm: 0.3,
        min_parallel_ratio: 0.60,
        cos_angle_min: 0.95,
        max_uncoupled_span_mm: Some(5.0),
    };
    let cont_res = audit_diff_pair(&cont);
    assert!(cont_res.delta_len_mm < 1e-6);
    assert!((cont_res.parallel_ratio - 0.60).abs() < 1e-6);
    assert!((cont_res.max_uncoupled_span_mm - 4.0).abs() < 1e-6);
    assert!(cont_res.pos_continuous && cont_res.neg_continuous && cont_res.commit_ready);

    // Tight uncoupled span limit (3.0mm < 4.0mm observed) MUST fail!
    let mut tight_unc = cont.clone();
    tight_unc.max_uncoupled_span_mm = Some(3.0);
    assert_eq!(audit_diff_pair(&tight_unc).finding.status, Verdict::Fail);

    // Missing reference plane (ref_plane_id = 0) -> MUST return Unknown and commit_ready = false!
    let mut no_ref = cont;
    no_ref.neg_segments[0].ref_plane_id = 0;
    let no_ref_res = audit_diff_pair(&no_ref);
    assert_eq!(no_ref_res.finding.status, Verdict::Unknown);
    assert!(!no_ref_res.commit_ready);
}

#[test]
fn r3_v32_counterexamples_layer_jump_collinear_split_and_slow_divergence() {
    // 1) Collinear split (Wave-3 S1 & S4): 1x10mm pos vs 2x5mm neg -> MUST yield 100% coupling, NOT 50%!
    let split = DiffPairAuditSpec {
        rule_id: "R3_SPLIT".into(),
        pair_name: "USB_SPLIT".into(),
        pos_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        neg_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 400_000 }, b: PointNm { x_nm: 5_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
            DiffSegment { a: PointNm { x_nm: 5_000_000, y_nm: 400_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 400_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        pos_via_height_nm: 0,
        neg_via_height_nm: 0,
        pos_vias: vec![],
        neg_vias: vec![],
        max_skew_mm: 0.1,
        min_edge_gap_mm: 0.1,
        max_edge_gap_mm: 0.3,
        min_parallel_ratio: 0.99,
        cos_angle_min: 0.95,
        max_uncoupled_span_mm: Some(0.1),
    };
    let sr = audit_diff_pair(&split);
    assert!((sr.parallel_ratio - 1.0).abs() < 1e-6, "collinear split must preserve 1.0 coupling, got {}", sr.parallel_ratio);
    assert!(sr.commit_ready);

    // 2) Same-XY layer jump WITHOUT explicit covering via -> pos_continuous MUST be false!
    let mut jump = split.clone();
    jump.pos_segments = vec![
        DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 5_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        DiffSegment { a: PointNm { x_nm: 5_000_000, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 2, width_nm: 200_000, ref_plane_id: 15 },
    ];
    let jr = audit_diff_pair(&jump);
    assert!(!jr.pos_continuous, "cross-layer jump without via MUST fail pos_continuous!");
    assert!(!jr.commit_ready);
    // Adding explicit covering via [1, 2] at (5mm, 0) restores pos_continuous!
    jump.pos_vias.push(DiffVia { center: PointNm { x_nm: 5_000_000, y_nm: 0 }, layers: vec![1, 2], height_nm: 0 });
    assert!(audit_diff_pair(&jump).pos_continuous);

    // 3) Slowly diverging line: midpoint edge gap is 0.20mm (valid), yet ends are 0.05mm and 0.35mm (invalid)!
    let diverge = DiffPairAuditSpec {
        rule_id: "R3_DIV".into(),
        pair_name: "USB_DIV".into(),
        pos_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 0 }, b: PointNm { x_nm: 10_000_000, y_nm: 0 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        neg_segments: vec![
            DiffSegment { a: PointNm { x_nm: 0, y_nm: 250_000 }, b: PointNm { x_nm: 10_000_000, y_nm: 550_000 }, layer: 1, width_nm: 200_000, ref_plane_id: 2 },
        ],
        pos_via_height_nm: 0,
        neg_via_height_nm: 0,
        pos_vias: vec![],
        neg_vias: vec![],
        max_skew_mm: 0.5,
        min_edge_gap_mm: 0.1,
        max_edge_gap_mm: 0.3,
        min_parallel_ratio: 0.5,
        cos_angle_min: 0.95,
        max_uncoupled_span_mm: None,
    };
    let dr = audit_diff_pair(&diverge);
    assert_eq!(dr.coupled_len_mm, 0.0, "slowly diverging pair exceeding edge gap at endpoints must NOT score coupled!");
    assert_eq!(dr.finding.status, Verdict::Fail);
}

#[test]
fn r4_crystal_guard_verifies_winding_enclosure_and_true_adjacent_perimeter_via_pitch() {
    let ring = vec![
        PointNm { x_nm: 0, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 4_000_000 },
        PointNm { x_nm: 0, y_nm: 4_000_000 },
    ];
    // V3.2 fix (Wave-3 S4 §3.1): 4 corner vias on a 4x4mm ring have adjacent perimeter pitch 4.0mm > 2.0mm -> MUST Fail!
    let corners_only = CrystalGuardSpec {
        rule_id: "R4_XTAL".into(),
        crystal_ref: "Y1".into(),
        sensitive_layer: 1,
        sensitive_points: vec![PointNm { x_nm: 2_000_000, y_nm: 2_000_000 }],
        keepout_clearance_mm: 0.5,
        foreign_segments: vec![],
        require_closed_guard_ring: true,
        guard_ring_poly: ring.clone(),
        guard_ring_connected_to_gnd: true,
        guard_via_points: ring.clone(),
        max_guard_via_spacing_mm: 2.0,
    };
    assert_eq!(
        audit_crystal_guard(&corners_only).status,
        Verdict::Fail,
        "4 corner vias on 4x4mm ring have 4mm perimeter pitch > 2mm limit and MUST fail!"
    );

    // Adding midpoint vias (8 vias spaced every 2.0mm around 16mm perimeter) -> Pass!
    let mut good = corners_only;
    good.guard_via_points = vec![
        PointNm { x_nm: 0, y_nm: 0 },
        PointNm { x_nm: 2_000_000, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 0 },
        PointNm { x_nm: 4_000_000, y_nm: 2_000_000 },
        PointNm { x_nm: 4_000_000, y_nm: 4_000_000 },
        PointNm { x_nm: 2_000_000, y_nm: 4_000_000 },
        PointNm { x_nm: 0, y_nm: 4_000_000 },
        PointNm { x_nm: 0, y_nm: 2_000_000 },
    ];
    assert_eq!(audit_crystal_guard(&good).status, Verdict::Pass);

    // Floating guard ring -> Fail
    let mut floating = good.clone();
    floating.guard_ring_connected_to_gnd = false;
    assert_eq!(audit_crystal_guard(&floating).status, Verdict::Fail);

    // Sensitive point outside ring -> Fail
    let mut outside = good;
    outside.sensitive_points = vec![PointNm { x_nm: 6_000_000, y_nm: 2_000_000 }];
    assert_eq!(audit_crystal_guard(&outside).status, Verdict::Fail);
}

#[test]
fn r5_bipartite_slot_matching_prevents_single_cap_covering_two_ic_pins() {
    let slots = vec![
        DemandSlot {
            slot_id: "U1.VDD1".into(),
            rail_net: "3V3".into(),
            return_net: "GND".into(),
            anchor_pt: PointNm { x_nm: 0, y_nm: 0 },
            min_value: 50e-9,
            max_value: 200e-9,
            max_distance_mm: 3.0,
        },
        DemandSlot {
            slot_id: "U1.VDD2".into(),
            rail_net: "3V3".into(),
            return_net: "GND".into(),
            anchor_pt: PointNm { x_nm: 1_000_000, y_nm: 0 },
            min_value: 50e-9,
            max_value: 200e-9,
            max_distance_mm: 3.0,
        },
    ];
    // Only ONE 100nF capacitor installed within reach of both pins -> MUST Fail (1/2 matched)!
    let one_cap = vec![InstalledPassive {
        ref_des: "C1".into(),
        net_a: "3V3".into(),
        net_b: "GND".into(),
        center: PointNm { x_nm: 500_000, y_nm: 0 },
        value: Some(100e-9),
        dnp: false,
        share_capacity: 1,
    }];
    let res1 = audit_missing_components("R5_DECAP", &slots, &one_cap);
    assert_eq!(res1.finding.status, Verdict::Fail);
    assert_eq!(res1.matched_slots.len(), 1);
    assert_eq!(res1.unsatisfied_slots.len(), 1);

    // Add second 100nF capacitor -> Pass (2/2 matched)!
    let mut two_caps = one_cap;
    two_caps.push(InstalledPassive {
        ref_des: "C2".into(),
        net_a: "GND".into(),
        net_b: "3V3".into(),
        center: PointNm { x_nm: 1_500_000, y_nm: 0 },
        value: Some(100e-9),
        dnp: false,
        share_capacity: 1,
    });
    let res2 = audit_missing_components("R5_DECAP", &slots, &two_caps);
    assert_eq!(res2.finding.status, Verdict::Pass);
    assert_eq!(res2.matched_slots.len(), 2);

    // Unparsed value on the only cap -> Unknown (never silently Pass!)
    let unparsed = vec![
        InstalledPassive {
            ref_des: "C1".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 0, y_nm: 0 },
            value: None,
            dnp: false,
            share_capacity: 1,
        },
    ];
    let res_unk = audit_missing_components("R5_DECAP", &slots[..1], &unparsed);
    assert_eq!(res_unk.finding.status, Verdict::Unknown);

    // V3.2 Wave-3 S4 R5 counterexamples:
    // (1) share_capacity == 0 must NEVER be silently promoted to 1
    let cap0 = vec![InstalledPassive {
        ref_des: "C0".into(),
        net_a: "3V3".into(),
        net_b: "GND".into(),
        center: PointNm { x_nm: 0, y_nm: 0 },
        value: Some(100e-9),
        dnp: false,
        share_capacity: 0,
    }];
    assert_eq!(audit_missing_components("R5_CAP0", &slots[..1], &cap0).finding.status, Verdict::Fail);

    // (2) Duplicate slot_id must Fail immediately instead of hiding 1/2 unmatched
    let dup_slots = vec![slots[0].clone(), slots[0].clone()];
    let one_ok = vec![InstalledPassive {
        ref_des: "C1".into(),
        net_a: "3V3".into(),
        net_b: "GND".into(),
        center: PointNm { x_nm: 0, y_nm: 0 },
        value: Some(100e-9),
        dnp: false,
        share_capacity: 1,
    }];
    assert_eq!(audit_missing_components("R5_DUP", &dup_slots, &one_ok).finding.status, Verdict::Fail);

    // (3) Order-independent dual Kuhn: known cap can serve A or B, unknown cap can ONLY serve A.
    // Regardless of whether Kuhn matches known cap to A first, optimistic match covers BOTH -> MUST be Unknown (never order-dependent Fail)!
    let slots_ab = vec![
        DemandSlot {
            slot_id: "A".into(),
            rail_net: "3V3".into(),
            return_net: "GND".into(),
            anchor_pt: PointNm { x_nm: 0, y_nm: 0 },
            min_value: 50e-9,
            max_value: 200e-9,
            max_distance_mm: 2.0,
        },
        DemandSlot {
            slot_id: "B".into(),
            rail_net: "3V3".into(),
            return_net: "GND".into(),
            anchor_pt: PointNm { x_nm: 3_000_000, y_nm: 0 },
            min_value: 50e-9,
            max_value: 200e-9,
            max_distance_mm: 2.0,
        },
    ];
    let mixed_caps = vec![
        InstalledPassive {
            ref_des: "C_KNOWN".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 1_500_000, y_nm: 0 }, // reaches BOTH A and B (1.5mm <= 2.0mm)
            value: Some(100e-9),
            dnp: false,
            share_capacity: 1,
        },
        InstalledPassive {
            ref_des: "C_UNK".into(),
            net_a: "3V3".into(),
            net_b: "GND".into(),
            center: PointNm { x_nm: 0, y_nm: 0 }, // reaches ONLY A (3.0mm > 2.0mm to B)
            value: None,
            dnp: false,
            share_capacity: 1,
        },
    ];
    assert_eq!(
        audit_missing_components("R5_ORDER", &slots_ab, &mixed_caps).finding.status,
        Verdict::Unknown,
        "dual Kuhn must return Unknown regardless of known-cap matching order!"
    );
}

#[test]
fn r6_r7_r8_r9_ti_engineering_auditors_catch_wave4_s1_counterexamples() {
    // R6: Buck hot-loop + SW compactness + FB/SW gap
    let r6_ok = audit_switching_hot_loop(
        "R6_BUCK",
        &SwitchingHotLoopSpec {
            topology: Some(SwitchingTopology::Buck),
            hot_loop_poly: Some(vec![
                PointNm { x_nm: 0, y_nm: 0 },
                PointNm { x_nm: 3_000_000, y_nm: 0 },
                PointNm { x_nm: 3_000_000, y_nm: 2_000_000 },
                PointNm { x_nm: 0, y_nm: 2_000_000 },
            ]),
            max_hot_loop_area_mm2: Some(10.0),
            sw_copper_rects: vec![(
                1,
                BoundsNm { min_x_nm: 1_000_000, min_y_nm: 0, max_x_nm: 3_000_000, max_y_nm: 2_000_000 },
            )],
            max_sw_area_mm2: Some(6.0),
            fb_traces: vec![TraceSeg2D {
                id: "FB1".into(),
                layer: 1,
                a: PointNm { x_nm: 5_000_000, y_nm: 0 },
                b: PointNm { x_nm: 5_000_000, y_nm: 2_000_000 },
                width_nm: 200_000,
            }],
            min_fb_sw_gap_mm: Some(1.0),
        },
    );
    assert_eq!(r6_ok.finding.status, Verdict::Pass);

    // R6 fail: FB runs 0.3mm from SW copper (< 1.0mm)
    let r6_bad = audit_switching_hot_loop(
        "R6_FB_CLOSE",
        &SwitchingHotLoopSpec {
            topology: Some(SwitchingTopology::Boost),
            hot_loop_poly: Some(vec![
                PointNm { x_nm: 0, y_nm: 0 },
                PointNm { x_nm: 2_000_000, y_nm: 0 },
                PointNm { x_nm: 2_000_000, y_nm: 2_000_000 },
                PointNm { x_nm: 0, y_nm: 2_000_000 },
            ]),
            max_hot_loop_area_mm2: Some(10.0),
            sw_copper_rects: vec![(
                1,
                BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 2_000_000, max_y_nm: 2_000_000 },
            )],
            max_sw_area_mm2: Some(6.0),
            fb_traces: vec![TraceSeg2D {
                id: "FB_BAD".into(),
                layer: 1,
                a: PointNm { x_nm: 2_400_000, y_nm: 0 },
                b: PointNm { x_nm: 2_400_000, y_nm: 2_000_000 },
                width_nm: 200_000,
            }],
            min_fb_sw_gap_mm: Some(1.0),
        },
    );
    assert_eq!(r6_bad.finding.status, Verdict::Fail);

    // R7: Catches trace crossing reference-plane split slot AND missing return GND via!
    let r7_split = audit_reference_return_path(
        "R7_SPLIT",
        &ReferenceReturnSpec {
            signal_traces: vec![TraceSeg2D {
                id: "USB_DP".into(),
                layer: 1,
                a: PointNm { x_nm: 2_000_000, y_nm: 5_000_000 },
                b: PointNm { x_nm: 12_000_000, y_nm: 5_000_000 },
                width_nm: 150_000,
            }],
            ref_plane_bounds: Some(BoundsNm {
                min_x_nm: 0,
                min_y_nm: 0,
                max_x_nm: 20_000_000,
                max_y_nm: 10_000_000,
            }),
            ref_plane_voids: vec![BoundsNm {
                min_x_nm: 6_500_000,
                min_y_nm: 2_000_000,
                max_x_nm: 7_500_000,
                max_y_nm: 8_000_000,
            }],
            min_void_clearance_mm: 0.25,
            min_plane_edge_mm: 1.0,
            transitions: vec![SignalViaTransition {
                id: "V_USB".into(),
                center: PointNm { x_nm: 12_000_000, y_nm: 5_000_000 },
                from_layer: 1,
                to_layer: 4,
                via_stub_mm: Some(0.1),
            }],
            gnd_return_vias: Some(vec![PointNm { x_nm: 12_500_000, y_nm: 5_000_000 }]),
            max_return_via_dist_mm: 5.08,
            max_via_stub_mm: Some(0.381),
        },
    );
    assert_eq!(r7_split.status, Verdict::Fail);
    assert!(r7_split.witness.contains("void#0"));

    // R8: Exact Wave-4 S1 pad_array + solid_or_spoke counterexamples!
    // 4x4 mm EPAD with 4 well-spread solid vias at (1,1),(3,1),(1,3),(3,3) -> Pass (r_max = sqrt(2) = 1.414mm <= 2.0mm)
    let epad = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 4_000_000, max_y_nm: 4_000_000 };
    let good_vias = vec![
        ThermalViaCandidate { id: "V1".into(), center: PointNm { x_nm: 1_000_000, y_nm: 1_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
        ThermalViaCandidate { id: "V2".into(), center: PointNm { x_nm: 3_000_000, y_nm: 1_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
        ThermalViaCandidate { id: "V3".into(), center: PointNm { x_nm: 1_000_000, y_nm: 3_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
        ThermalViaCandidate { id: "V4".into(), center: PointNm { x_nm: 3_000_000, y_nm: 3_000_000 }, drill_nm: 200_000, solid_connected: Some(true) },
    ];
    let r8_pass = audit_thermal_pad_vias(
        "R8_OK",
        &ThermalPadAuditSpec {
            epad_bounds: epad,
            vias: good_vias.clone(),
            min_in_pad_vias: 4,
            min_density_per_mm2: 0.25,
            max_coverage_radius_mm: 2.0,
            require_solid_connection: true,
        },
    );
    assert_eq!(r8_pass.finding.status, Verdict::Pass);
    assert_eq!(r8_pass.in_pad_valid_count, 4);

    // Move V4 from (3,3) to (2,1): density still 4/16=0.25, but corner (4,4) is sqrt(10)=3.16mm > 2.0mm -> FAIL!
    let mut clustered = good_vias.clone();
    clustered[3].center = PointNm { x_nm: 2_000_000, y_nm: 1_000_000 };
    let r8_cluster = audit_thermal_pad_vias(
        "R8_CLUSTER",
        &ThermalPadAuditSpec {
            epad_bounds: epad,
            vias: clustered,
            min_in_pad_vias: 4,
            min_density_per_mm2: 0.25,
            max_coverage_radius_mm: 2.0,
            require_solid_connection: true,
        },
    );
    assert_eq!(r8_cluster.finding.status, Verdict::Fail);

    // Thermal-relief spokes on 1 via -> FAIL!
    let mut spoke = good_vias;
    spoke[0].solid_connected = Some(false);
    let r8_spoke = audit_thermal_pad_vias(
        "R8_SPOKE",
        &ThermalPadAuditSpec {
            epad_bounds: epad,
            vias: spoke,
            min_in_pad_vias: 4,
            min_density_per_mm2: 0.25,
            max_coverage_radius_mm: 2.0,
            require_solid_connection: true,
        },
    );
    assert_eq!(r8_spoke.finding.status, Verdict::Fail);

    // R9: Catches clock trace closer than 50 mil (1.27mm) AND far-end delayed skew compensation!
    let r9_bad = audit_diff_crosstalk_and_local_skew(
        "R9_CLK",
        &DiffCrosstalkAndSkewSpec {
            pair_name: "USB2".into(),
            pair_traces: vec![TraceSeg2D {
                id: "USB_DP".into(),
                layer: 1,
                a: PointNm { x_nm: 0, y_nm: 0 },
                b: PointNm { x_nm: 10_000_000, y_nm: 0 },
                width_nm: 150_000,
            }],
            foreign_neighbors: vec![ForeignNeighborTrace {
                id: "MCLK".into(),
                peer_kind: CrosstalkPeerKind::ClockOrPeriodic,
                seg: TraceSeg2D {
                    id: "MCLK".into(),
                    layer: 1,
                    a: PointNm { x_nm: 0, y_nm: 800_000 },
                    b: PointNm { x_nm: 10_000_000, y_nm: 800_000 },
                    width_nm: 150_000,
                },
            }],
            min_other_pair_edge_mm: 0.762,
            min_general_edge_mm: 0.762,
            min_clock_edge_mm: 1.270,
            skew_recovery_span_mm: Some(25.0),
            max_skew_recovery_span_mm: Some(6.35),
            exit_skew_mm: Some(0.05),
            max_exit_skew_mm: Some(1.27),
        },
    );
    assert_eq!(r9_bad.status, Verdict::Fail);
    assert!(r9_bad.witness.contains("ClockOrPeriodic"));
    assert!(r9_bad.witness.contains("compensated too late"));
}
