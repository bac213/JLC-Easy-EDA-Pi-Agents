use super::tests::mk_box;
use super::*;
use crate::voxel3d::VoxelGrid3D;
use crate::{BoundsNm, PointNm};
use std::collections::{HashMap, HashSet};

#[test]
fn bus_plan_to_route_hints_routes_haas_fig2_zero_drc_and_e7_keepout_safe() {
    use crate::bus_plan::{
        plan_bus_layers_and_vias, BusFrameSpec, BusLane, BusPlanLane, BusPlanRequest,
        LayerTransitionRule,
    };
    let mk_lane = |id: &str, s: usize, e: usize| BusPlanLane {
        base: BusLane {
            id: id.into(),
            net: id.into(),
            start_rank: s,
            end_rank: e,
            start_layer: 1,
            end_layer: 1,
            is_diff_pair: false,
            start_polarity_cw: true,
            end_polarity_cw: true,
        },
        allowed_layer_mask: 0,
    };
    // Scaled spacious 2-layer bus with Haas Fig.2 permutation [1, 3, 0, 2]
    let mut frame = BusFrameSpec::haas_default(8_000_000);
    frame.lane_pitch_nm = 600_000;
    frame.via_center_gap_nm = 550_000;
    frame.same_lane_via_gap_nm = 900_000;
    frame.source_escape_band_nm = 1_000_000;
    frame.destination_end_margin_nm = 1_000_000;
    let plan_req = BusPlanRequest {
        lanes: vec![
            mk_lane("L1", 0, 1),
            mk_lane("L2", 1, 3),
            mk_lane("L3", 2, 0),
            mk_lane("L4", 3, 2),
        ],
        available_layers: vec![1, 2],
        frame,
        crossing_windows: vec![],
        fixed_keepouts: vec![],
        transition: LayerTransitionRule {
            max_changes_per_lane: 3,
            global_allowed_layer_mask: 0,
            via_keepout: vec![],
        },
        max_crossing_states: 10_000,
        max_layer_states: 50_000,
        max_backbone_candidates: 8,
    };
    let plan = plan_bus_layers_and_vias(&plan_req).expect("Haas Fig.2 bus plan MUST succeed");
    assert_eq!(plan.objective.layer_changes, 4);

    let window = BoundsNm {
        min_x_nm: -1_500_000,
        min_y_nm: -1_500_000,
        max_x_nm: 9_500_000,
        max_y_nm: 3_500_000,
    };
    let mut pads = Vec::new();
    let mut connections = Vec::new();
    for (idx, &(id, sr, er)) in [("L1", 0usize, 1usize), ("L2", 1, 3), ("L3", 2, 0), ("L4", 3, 2)]
        .iter()
        .enumerate()
    {
        let from_pt = PointNm { x_nm: 0, y_nm: (sr as i64) * frame.lane_pitch_nm };
        let to_pt = PointNm { x_nm: 8_000_000, y_nm: (er as i64) * frame.lane_pitch_nm };
        let fb = mk_box(from_pt.x_nm, from_pt.y_nm, 100_000, 100_000);
        let tb = mk_box(to_pt.x_nm, to_pt.y_nm, 100_000, 100_000);
        pads.push(Pad3D { id: format!("S{idx}"), net: id.into(), layer: 1, center: from_pt, bounds: fb });
        pads.push(Pad3D { id: format!("D{idx}"), net: id.into(), layer: 1, center: to_pt, bounds: tb });
        connections.push(RouteConnection {
            id: id.into(),
            net: id.into(),
            from_layer: 1,
            to_layer: 1,
            from_pt,
            to_pt,
            from_bounds: fb,
            to_bounds: tb,
            priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        });
    }
    let mut rreq = Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1, 2],
        track_width_nm: 127_000,
        clearance_nm: 105_000,
        via_hole_nm: 150_000,
        via_diameter_nm: 250_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads,
        connections,
        hints: vec![],
        map_spec: None,
    };
    rreq.hints = bus_plan_to_route_hints(&plan, &rreq).expect("hint conversion MUST succeed");
    assert!(rreq.hints.iter().any(|h| matches!(h, RouteHint3D::PlanCorridor { .. })));
    assert!(rreq.hints.iter().any(|h| matches!(h, RouteHint3D::ViaCorridor { .. })));

    // E7 verification: inject a lane-share Keepout overlapping L1's start-pad escape box -> must NOT deadlock!
    rreq.hints.push(RouteHint3D::Keepout {
        layer: 1,
        bounds: mk_box(0, 0, 180_000, 180_000),
        allow_net: "OTHER_LANE".into(),
    });
    let res = route_3d_materialized(&rreq).expect("router3d MUST route planned 4-lane bus");
    assert!(res.unresolved.is_empty(), "unresolved: {:?}", res.unresolved);
    assert!(res.verification.complete && res.verification.conflicts == Some(0));
}

#[test]
fn per_net_width_enforces_real_copper_volume_and_mixed_widths() {
    // Two solid vertical walls at x=3.0mm leave a 0.76mm vertical gap (y in [-0.38mm, +0.38mm]):
    // - A 0.18mm signal trace needs 0.18 + 2*0.15 = 0.48mm -> FITS straight through the 0.76mm gap!
    // - A 0.60mm power trace needs 0.60 + 2*0.15 = 0.90mm -> MUST NOT squeeze through the 0.76mm gap!
    let window = mk_box(3_000_000, 0, 4_000_000, 3_000_000);
    let top_wall = BoundsNm {
        min_x_nm: 2_800_000,
        max_x_nm: 3_200_000,
        min_y_nm: 380_000,
        max_y_nm: 2_900_000,
    };
    let bot_wall = BoundsNm {
        min_x_nm: 2_800_000,
        max_x_nm: 3_200_000,
        min_y_nm: -2_900_000,
        max_y_nm: -380_000,
    };
    let p_a = PointNm { x_nm: 500_000, y_nm: 0 };
    let p_b = PointNm { x_nm: 5_500_000, y_nm: 0 };
    let pad_a = mk_box(p_a.x_nm, p_a.y_nm, 400_000, 400_000);
    let pad_b = mk_box(p_b.x_nm, p_b.y_nm, 400_000, 400_000);

    let mk_req = |width_nm: Option<i64>| Route3DRequest {
        window,
        usable: window,
        grid_nm: 50_000,
        layers: vec![1],
        track_width_nm: 180_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 500_000,
        allow_vias: false,
        obstacles: vec![
            Obstacle3D { layer: 12, net: "".into(), bounds: top_wall },
            Obstacle3D { layer: 12, net: "".into(), bounds: bot_wall },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "PA".into(), net: "VBUS".into(), layer: 1, center: p_a, bounds: pad_a },
            Pad3D { id: "PB".into(), net: "VBUS".into(), layer: 1, center: p_b, bounds: pad_b },
        ],
        connections: vec![RouteConnection {
            id: "c_vbus".into(),
            net: "VBUS".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: p_a,
            to_pt: p_b,
            from_bounds: pad_a,
            to_bounds: pad_b,
            priority: 20,
            width_nm,
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };

    // 0.18 mm fits cleanly through the 0.76 mm gap
    let thin = route_3d_materialized(&mk_req(Some(180_000))).unwrap();
    assert_eq!(thin.unresolved.len(), 0, "0.18mm trace must pass 0.76mm slot");
    assert!(thin.tracks.iter().all(|t| t.width_nm == 180_000));
    assert_eq!(thin.verification.conflicts, Some(0));

    // 0.60 mm requires 0.90 mm -> MUST be rejected (no illegal copper squeeze!)
    let thick = route_3d_materialized(&mk_req(Some(600_000))).unwrap();
    assert_eq!(thick.unresolved.len(), 1, "0.60mm trace must NOT squeeze through 0.76mm slot");
}

#[test]
fn typec_under_body_vbus_bridge_avoids_npth_holes_and_keeps_cc_top_layer() {
    // Real Type-C 16-pin geometry: A4B9(-2.4, 2.38) & B4A9(+2.4, 2.38) VBUS_IN pads,
    // CC1(-1.25, 2.38) & CC2(+1.75, 2.38) in between, two NPTH positioning pegs at x=±2.95mm, y=+0.8mm.
    // R1/R2 sit near the top edge (y=4.2mm), so VBUS_IN (0.45mm wide) bridges cleanly UNDERNEATH J1
    // behind the pad row while staying strictly clear of both NPTH pegs, and CC1/CC2 exit straight up!
    let window = BoundsNm {
        min_x_nm: -5_000_000,
        max_x_nm: 5_000_000,
        min_y_nm: -1_500_000,
        max_y_nm: 4_800_000,
    };
    let pad_v1 = mk_box(-2_400_000, 2_380_000, 160_000, 450_000);
    let pad_cc1 = mk_box(-1_250_000, 2_380_000, 140_000, 450_000);
    let pad_cc2 = mk_box(1_750_000, 2_380_000, 140_000, 450_000);
    let pad_v2 = mk_box(2_400_000, 2_380_000, 160_000, 450_000);
    let pad_r1 = mk_box(-1_250_000, 4_200_000, 250_000, 250_000);
    let pad_r2 = mk_box(1_750_000, 4_200_000, 250_000, 250_000);
    let npth_l = mk_box(-2_950_000, 800_000, 325_000, 325_000);
    let npth_r = mk_box(2_950_000, 800_000, 325_000, 325_000);

    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 50_000,
        layers: vec![1],
        track_width_nm: 180_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 500_000,
        allow_vias: false,
        obstacles: vec![
            Obstacle3D { layer: 12, net: "".into(), bounds: npth_l },
            Obstacle3D { layer: 12, net: "".into(), bounds: npth_r },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "J1.GND1".into(), net: "GND".into(), layer: 1, center: PointNm { x_nm: -3_200_000, y_nm: 2_380_000 }, bounds: mk_box(-3_200_000, 2_380_000, 200_000, 450_000) },
            Pad3D { id: "J1.V1".into(), net: "VBUS_IN".into(), layer: 1, center: PointNm { x_nm: -2_400_000, y_nm: 2_380_000 }, bounds: pad_v1 },
            Pad3D { id: "J1.CC1".into(), net: "CC1".into(), layer: 1, center: PointNm { x_nm: -1_250_000, y_nm: 2_380_000 }, bounds: pad_cc1 },
            Pad3D { id: "J1.CC2".into(), net: "CC2".into(), layer: 1, center: PointNm { x_nm: 1_750_000, y_nm: 2_380_000 }, bounds: pad_cc2 },
            Pad3D { id: "J1.V2".into(), net: "VBUS_IN".into(), layer: 1, center: PointNm { x_nm: 2_400_000, y_nm: 2_380_000 }, bounds: pad_v2 },
            Pad3D { id: "J1.GND2".into(), net: "GND".into(), layer: 1, center: PointNm { x_nm: 3_200_000, y_nm: 2_380_000 }, bounds: mk_box(3_200_000, 2_380_000, 200_000, 450_000) },
            Pad3D { id: "R1.1".into(), net: "CC1".into(), layer: 1, center: PointNm { x_nm: -1_250_000, y_nm: 4_200_000 }, bounds: pad_r1 },
            Pad3D { id: "R2.1".into(), net: "CC2".into(), layer: 1, center: PointNm { x_nm: 1_750_000, y_nm: 4_200_000 }, bounds: pad_r2 },
        ],
        connections: vec![
            RouteConnection {
                id: "c_vbus".into(), net: "VBUS_IN".into(), from_layer: 1, to_layer: 1,
                from_pt: PointNm { x_nm: -2_400_000, y_nm: 2_380_000 },
                to_pt: PointNm { x_nm: 2_400_000, y_nm: 2_380_000 },
                from_bounds: pad_v1, to_bounds: pad_v2, priority: 10,
                width_nm: Some(450_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "c_cc1".into(), net: "CC1".into(), from_layer: 1, to_layer: 1,
                from_pt: PointNm { x_nm: -1_250_000, y_nm: 2_380_000 },
                to_pt: PointNm { x_nm: -1_250_000, y_nm: 4_200_000 },
                from_bounds: pad_cc1, to_bounds: pad_r1, priority: 10,
                width_nm: Some(180_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "c_cc2".into(), net: "CC2".into(), from_layer: 1, to_layer: 1,
                from_pt: PointNm { x_nm: 1_750_000, y_nm: 2_380_000 },
                to_pt: PointNm { x_nm: 1_750_000, y_nm: 4_200_000 },
                from_bounds: pad_cc2, to_bounds: pad_r2, priority: 10,
                width_nm: Some(180_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };

    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0, "all 3 nets must route single-sided: {:?}", res.unresolved);
    assert_eq!(res.vias.len(), 0);
    assert!(res.tracks.iter().any(|t| t.net == "VBUS_IN" && t.width_nm == 450_000), "VBUS_IN trunk must have 0.45mm width");
    assert!(res.tracks.iter().any(|t| t.net == "VBUS_IN" && t.a.y_nm < 1_900_000), "VBUS_IN must route under J1 body behind pad row: {:?}", res.tracks);
    assert!(res.tracks.iter().any(|t| t.net == "CC1" && t.width_nm == 180_000));
    assert!(res.verification.complete && res.verification.conflicts == Some(0));
}

#[test]
fn steiner_t_junction_reuses_same_net_trunk_with_exact_zero_gap_continuity() {
    // Classic T-topology (mirrors R3.1 -- U1.8 horizontal trunk with C6.1 directly below):
    //   R3.1 at (-4.0, 0.0), U1.8 at (0.0, 0.0), C6.1 at (-2.0, -2.5)
    // Without Steiner T-junction, C6.1->U1.8 is forced diagonally ~3.2mm to U1.8.
    // With Steiner T-junction, C6.1 drops straight up (~2.5mm) into the horizontal trunk at (-2.0, 0.0)!
    let p_r3 = PointNm { x_nm: -4_000_000, y_nm: 0 };
    let p_u1 = PointNm { x_nm: 0, y_nm: 0 };
    let p_c6 = PointNm { x_nm: -2_000_000, y_nm: -2_500_000 };
    let b_r3 = mk_box(p_r3.x_nm, p_r3.y_nm, 300_000, 300_000);
    let b_u1 = mk_box(p_u1.x_nm, p_u1.y_nm, 300_000, 450_000);
    let b_c6 = mk_box(p_c6.x_nm, p_c6.y_nm, 300_000, 300_000);

    let win = BoundsNm { min_x_nm: -6_000_000, min_y_nm: -4_500_000, max_x_nm: 2_000_000, max_y_nm: 2_000_000 };
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "R3.1".into(), net: "VBUS_5V".into(), layer: 1, center: p_r3, bounds: b_r3 },
            Pad3D { id: "U1.8".into(), net: "VBUS_5V".into(), layer: 1, center: p_u1, bounds: b_u1 },
            Pad3D { id: "C6.1".into(), net: "VBUS_5V".into(), layer: 1, center: p_c6, bounds: b_c6 },
        ],
        connections: vec![
            RouteConnection {
                id: "c_trunk".into(), net: "VBUS_5V".into(), from_layer: 1, to_layer: 1,
                from_pt: p_r3, to_pt: p_u1, from_bounds: b_r3, to_bounds: b_u1,
                priority: 20, width_nm: Some(400_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "c_tap".into(), net: "VBUS_5V".into(), from_layer: 1, to_layer: 1,
                from_pt: p_c6, to_pt: p_u1, from_bounds: b_c6, to_bounds: b_u1,
                priority: 10, width_nm: Some(400_000), clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };

    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "unresolved: {:?}", res.unresolved);
    assert!(res.vias.is_empty());
    assert!(res.verification.complete && res.verification.conflicts == Some(0));

    // 1. Total copper length must be Steiner (~6.5 mm), strictly shorter than star-MST (~7.2+ mm)!
    let total_len_mm: f64 = res
        .tracks
        .iter()
        .map(|t| {
            let dx = (t.b.x_nm - t.a.x_nm) as f64 / 1e6;
            let dy = (t.b.y_nm - t.a.y_nm) as f64 / 1e6;
            dx.hypot(dy)
        })
        .sum();
    assert!(
        total_len_mm < 6.85,
        "Steiner T-junction should keep total copper ~6.5mm (got {:.3}mm): {:?}",
        total_len_mm,
        res.tracks
    );

    // 2. Exact 0nm vertex-to-vertex graph connectivity across all 3 pads after smooth::polish!
    let mut adj: HashMap<PointNm, Vec<PointNm>> = HashMap::new();
    for t in &res.tracks {
        adj.entry(t.a).or_default().push(t.b);
        adj.entry(t.b).or_default().push(t.a);
    }
    let mut seen: HashSet<PointNm> = HashSet::new();
    let mut stack = vec![p_r3];
    while let Some(cur) = stack.pop() {
        if !seen.insert(cur) {
            continue;
        }
        if let Some(nbrs) = adj.get(&cur) {
            stack.extend(nbrs.iter().copied());
        }
    }
    assert!(seen.contains(&p_u1), "U1.8 must be vertex-connected with 0nm gap: {:?}", res.tracks);
    assert!(seen.contains(&p_c6), "C6.1 must be vertex-connected with 0nm gap: {:?}", res.tracks);

    // 3. The branch from C6.1 must tap onto the trunk cleanly near x=-2mm (NOT slash to U1.8 at x=0)!
    let tap_tracks: Vec<&MaterializedTrack> = res.tracks.iter().filter(|t| t.conn_id == "c_tap").collect();
    assert!(!tap_tracks.is_empty());
    assert!(
        tap_tracks.iter().all(|t| t.a.x_nm < -1_000_000 && t.b.x_nm < -1_000_000),
        "c_tap must form a clean T-branch near x=-2mm instead of diagonal V-fork to U1.8: {:?}",
        tap_tracks
    );
}

#[test]
fn steiner_four_pin_net_maintains_single_connected_component() {
    // 4-pin net in cross/H formation: ensures Union-Find never produces 2 disconnected islands!
    let p0 = PointNm { x_nm: 0, y_nm: 0 };
    let p1 = PointNm { x_nm: 4_000_000, y_nm: 0 };
    let p2 = PointNm { x_nm: 1_500_000, y_nm: 2_500_000 };
    let p3 = PointNm { x_nm: 2_500_000, y_nm: -2_500_000 };
    let mk_p = |id: &str, pt: PointNm| Pad3D {
        id: id.into(),
        net: "TIMING".into(),
        layer: 1,
        center: pt,
        bounds: mk_box(pt.x_nm, pt.y_nm, 250_000, 250_000),
    };
    let pads = vec![mk_p("P0", p0), mk_p("P1", p1), mk_p("P2", p2), mk_p("P3", p3)];
    let mk_c = |id: &str, a: PointNm, b: PointNm, prio: i32| RouteConnection {
        id: id.into(),
        net: "TIMING".into(),
        from_layer: 1,
        to_layer: 1,
        from_pt: a,
        to_pt: b,
        from_bounds: mk_box(a.x_nm, a.y_nm, 250_000, 250_000),
        to_bounds: mk_box(b.x_nm, b.y_nm, 250_000, 250_000),
        priority: prio,
        width_nm: Some(200_000),
        clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
    };
    let win = BoundsNm { min_x_nm: -2_000_000, min_y_nm: -4_000_000, max_x_nm: 6_000_000, max_y_nm: 4_000_000 };
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads,
        connections: vec![
            mk_c("c01", p0, p1, 30),
            mk_c("c02", p0, p2, 20),
            mk_c("c13", p1, p3, 10),
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty());
    assert!(res.verification.complete && res.verification.conflicts == Some(0));

    let mut adj: HashMap<PointNm, Vec<PointNm>> = HashMap::new();
    for t in &res.tracks {
        adj.entry(t.a).or_default().push(t.b);
        adj.entry(t.b).or_default().push(t.a);
    }
    let mut seen: HashSet<PointNm> = HashSet::new();
    let mut stack = vec![p0];
    while let Some(cur) = stack.pop() {
        if !seen.insert(cur) {
            continue;
        }
        if let Some(nbrs) = adj.get(&cur) {
            stack.extend(nbrs.iter().copied());
        }
    }
    for target in [p0, p1, p2, p3] {
        assert!(seen.contains(&target), "pad {:?} must be connected in single tree: {:?}", target, res.tracks);
    }
}

#[test]
fn via_in_pad_strictly_forbidden_even_on_same_net_smd_pads() {
    // Connect Top SMD pad directly above Bottom SMD pad of the SAME net:
    // Router MUST fan out (dogbone) and place the via completely OUTSIDE both pads (ZERO Via-in-Pad!).
    let win = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 10_000_000, max_y_nm: 10_000_000 };
    let top_pt = PointNm { x_nm: 5_000_000, y_nm: 5_000_000 };
    let bot_pt = PointNm { x_nm: 5_000_000, y_nm: 5_000_000 };
    let top_box = mk_box(5_000_000, 5_000_000, 600_000, 1_400_000);
    let bot_box = mk_box(5_000_000, 5_000_000, 600_000, 1_400_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "p_top".into(), net: "VBUS_5V".into(), layer: 1, center: top_pt, bounds: top_box },
            Pad3D { id: "p_bot".into(), net: "VBUS_5V".into(), layer: 2, center: bot_pt, bounds: bot_box },
        ],
        connections: vec![RouteConnection {
            id: "c_via_out".into(),
            net: "VBUS_5V".into(),
            from_layer: 1,
            to_layer: 2,
            from_pt: top_pt,
            to_pt: bot_pt,
            from_bounds: top_box,
            to_bounds: bot_box,
            priority: 10,
            width_nm: Some(250_000),
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "dogbone via route must succeed: {:?}", res.unresolved);
    assert!(!res.vias.is_empty(), "must use a via to cross Top->Bottom");
    let via_r = (req.via_diameter_nm + 1) / 2;
    for v in &res.vias {
        for pad in &req.pads {
            let dx = (pad.bounds.min_x_nm - v.x_nm).max(v.x_nm - pad.bounds.max_x_nm).max(0) as i128;
            let dy = (pad.bounds.min_y_nm - v.y_nm).max(v.y_nm - pad.bounds.max_y_nm).max(0) as i128;
            assert!(
                dx * dx + dy * dy >= (via_r as i128 - 50_000).max(0).pow(2),
                "Via-in-Pad detected! via=({}, {}) overlaps pad {:?}",
                v.x_nm, v.y_nm, pad.bounds
            );
        }
    }
}

#[test]
fn steiner_junctions_have_zero_acute_angles_and_zero_y_forks() {
    // Horizontal GND bus (p0 -> p1) plus off-axis pads p2 and p3 above the bus:
    // Every T-junction vertex MUST meet at >= 90° (ZERO acute < 90° Y-forks or acid traps!).
    let win = BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 16_000_000, max_y_nm: 10_000_000 };
    let p0 = PointNm { x_nm: 2_000_000, y_nm: 3_000_000 };
    let p1 = PointNm { x_nm: 14_000_000, y_nm: 3_000_000 };
    let p2 = PointNm { x_nm: 6_000_000, y_nm: 6_500_000 };
    let p3 = PointNm { x_nm: 10_000_000, y_nm: 6_500_000 };
    let mk_p = |id: &str, pt: PointNm| Pad3D {
        id: id.into(),
        net: "GND".into(),
        layer: 1,
        center: pt,
        bounds: mk_box(pt.x_nm, pt.y_nm, 500_000, 1_000_000),
    };
    let mk_c = |id: &str, a: PointNm, b: PointNm, prio: i32| RouteConnection {
        id: id.into(),
        net: "GND".into(),
        from_layer: 1,
        to_layer: 1,
        from_pt: a,
        to_pt: b,
        from_bounds: mk_box(a.x_nm, a.y_nm, 500_000, 1_000_000),
        to_bounds: mk_box(b.x_nm, b.y_nm, 500_000, 1_000_000),
        priority: prio,
        width_nm: Some(250_000),
        clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
    };
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: false,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![mk_p("p0", p0), mk_p("p1", p1), mk_p("p2", p2), mk_p("p3", p3)],
        connections: vec![
            mk_c("trunk", p0, p1, 30),
            mk_c("tap1", p0, p2, 20),
            mk_c("tap2", p1, p3, 10),
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty());

    // Check EVERY vertex with degree >= 2: no two incident rays may have dot > 0 (angle < 90°)!
    let mut rays: HashMap<(i32, PointNm), Vec<(i128, i128)>> = HashMap::new();
    for t in &res.tracks {
        if t.a == t.b {
            continue;
        }
        rays.entry((t.layer, t.a))
            .or_default()
            .push((i128::from(t.b.x_nm - t.a.x_nm), i128::from(t.b.y_nm - t.a.y_nm)));
        rays.entry((t.layer, t.b))
            .or_default()
            .push((i128::from(t.a.x_nm - t.b.x_nm), i128::from(t.a.y_nm - t.b.y_nm)));
    }
    for ((layer, pt), vecs) in &rays {
        for i in 0..vecs.len() {
            for j in (i + 1)..vecs.len() {
                let dot = vecs[i].0 * vecs[j].0 + vecs[i].1 * vecs[j].1;
                assert!(
                    dot <= 0,
                    "Acute (<90°) Y-fork/acid-trap at L{} ({}, {}): rays {:?} vs {:?} (dot={})",
                    layer, pt.x_nm, pt.y_nm, vecs[i], vecs[j], dot
                );
            }
        }
    }
}

#[test]
fn single_fat_power_net_auto_necks_down_from_fine_pitch_pad() {
    // Reproduce real HiFi board VSYS failure: single 1.2 mm power net exiting a 0.3 mm x 0.6 mm
    // fine-pitch QFN pad flanked by 0.65 mm-pitch neighbor pads on both sides!
    let win = mk_box(0, 0, 6_000_000, 4_000_000);
    let pad_at = |x: i64, y: i64| mk_box(x, y, 150_000, 300_000);
    let p_src = PointNm { x_nm: -2_000_000, y_nm: 0 };
    let p_dst = PointNm { x_nm: 3_000_000, y_nm: 0 };
    let dst_bounds = mk_box(3_000_000, 0, 500_000, 500_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_800,
        layers: vec![1, 2, 16],
        track_width_nm: 1_200_000, // 1.2 mm fat power net only!
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "U1.L".into(), net: "SIG_L".into(), layer: 1, center: PointNm { x_nm: -2_650_000, y_nm: 0 }, bounds: pad_at(-2_650_000, 0) },
            Pad3D { id: "U1.VSYS".into(), net: "VSYS".into(), layer: 1, center: p_src, bounds: pad_at(-2_000_000, 0) },
            Pad3D { id: "U1.R".into(), net: "SIG_R".into(), layer: 1, center: PointNm { x_nm: -1_350_000, y_nm: 0 }, bounds: pad_at(-1_350_000, 0) },
            Pad3D { id: "C1.1".into(), net: "VSYS".into(), layer: 1, center: p_dst, bounds: dst_bounds },
        ],
        connections: vec![RouteConnection {
            id: "c_vsys".into(),
            net: "VSYS".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: p_src,
            to_pt: p_dst,
            from_bounds: pad_at(-2_000_000, 0),
            to_bounds: dst_bounds,
            priority: 10,
            width_nm: Some(1_200_000),
            clearance_nm: Some(150_000), via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "fat VSYS trace must auto-neck-down cleanly: {:?}", res.unresolved);
    assert!(res.tracks.iter().any(|t| t.width_nm == 150_000), "must emit safe neck-down escape stub");
    assert!(res.tracks.iter().any(|t| t.width_nm == 1_200_000), "must widen back to 1.2mm trunk");
    assert_eq!(res.verification.conflicts, Some(0), "must have 0 copper conflicts: {:?}", res.verification);
}

#[test]
fn eight_layer_stackup_routes_through_inner_layers_when_outer_blocked() {
    // 8-layer board: Top(1), Bottom(2), Inner1..Inner6(15..20). Block L1, L2, L15, L16, L17, L18, L20
    // with solid walls across x=0 so only L19 (Inner5) is open!
    let win = mk_box(0, 0, 6_000_000, 3_000_000);
    let wall = mk_box(0, 0, 400_000, 3_000_000);
    let blocked_layers = [1, 2, 15, 16, 17, 18, 20];
    let obstacles: Vec<Obstacle3D> = blocked_layers
        .iter()
        .map(|&layer| Obstacle3D { layer, net: "BLOCK".into(), bounds: wall })
        .collect();
    let p_a = PointNm { x_nm: -4_000_000, y_nm: 0 };
    let p_b = PointNm { x_nm: 4_000_000, y_nm: 0 };
    let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 300_000, 300_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_800,
        layers: vec![1, 2, 15, 16, 17, 18, 19, 20],
        track_width_nm: 150_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles,
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "A".into(), net: "SIG8".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
            Pad3D { id: "B".into(), net: "SIG8".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
        ],
        connections: vec![RouteConnection {
            id: "c8".into(),
            net: "SIG8".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: p_a,
            to_pt: p_b,
            from_bounds: pad_box(p_a),
            to_bounds: pad_box(p_b),
            priority: 10,
            width_nm: None,
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "8-layer route must escape through open Inner5(19): {:?}", res.unresolved);
    assert!(res.tracks.iter().any(|t| t.layer == 19), "must route across Layer 19 (Inner5)");
    assert!(res.vias.len() >= 2, "must drop vias from L1 to L19 and back");
    assert_eq!(res.verification.conflicts, Some(0));
}

#[test]
fn per_connection_via_sizes_mixed_nets() {
    let win = BoundsNm {
        min_x_nm: -2_000_000,
        min_y_nm: -6_000_000,
        max_x_nm: 14_000_000,
        max_y_nm: 6_000_000,
    };
    let pad_box = |p: PointNm| BoundsNm {
        min_x_nm: p.x_nm - 200_000,
        min_y_nm: p.y_nm - 200_000,
        max_x_nm: p.x_nm + 200_000,
        max_y_nm: p.y_nm + 200_000,
    };
    let sig_a = PointNm { x_nm: 1_000_000, y_nm: 2_500_000 };
    let sig_b = PointNm { x_nm: 11_000_000, y_nm: 2_500_000 };
    let pwr_a = PointNm { x_nm: 1_000_000, y_nm: -2_500_000 };
    let pwr_b = PointNm { x_nm: 11_000_000, y_nm: -2_500_000 };

    // Block Top Layer 1 across x=5.5..6.5mm so BOTH nets must drop vias to Bottom Layer 2 and return
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 150_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![Obstacle3D {
            layer: 1,
            net: "WALL".into(),
            bounds: BoundsNm {
                min_x_nm: 5_500_000,
                min_y_nm: -5_500_000,
                max_x_nm: 6_500_000,
                max_y_nm: 5_500_000,
            },
        }],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "SA".into(), net: "SIG".into(), layer: 1, center: sig_a, bounds: pad_box(sig_a) },
            Pad3D { id: "SB".into(), net: "SIG".into(), layer: 1, center: sig_b, bounds: pad_box(sig_b) },
            Pad3D { id: "PA".into(), net: "VBUS".into(), layer: 1, center: pwr_a, bounds: pad_box(pwr_a) },
            Pad3D { id: "PB".into(), net: "VBUS".into(), layer: 1, center: pwr_b, bounds: pad_box(pwr_b) },
        ],
        connections: vec![
            RouteConnection {
                id: "c_sig".into(),
                net: "SIG".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: sig_a,
                to_pt: sig_b,
                from_bounds: pad_box(sig_a),
                to_bounds: pad_box(sig_b),
                priority: 15,
                width_nm: Some(150_000),
                clearance_nm: Some(150_000),
                via_hole_nm: Some(200_000),
                via_diameter_nm: Some(350_000),
            },
            RouteConnection {
                id: "c_pwr".into(),
                net: "VBUS".into(),
                from_layer: 1,
                to_layer: 1,
                from_pt: pwr_a,
                to_pt: pwr_b,
                from_bounds: pad_box(pwr_a),
                to_bounds: pad_box(pwr_b),
                priority: 10,
                width_nm: Some(400_000),
                clearance_nm: Some(150_000),
                via_hole_nm: Some(400_000),
                via_diameter_nm: Some(800_000),
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "mixed via sizes must resolve: {:?}", res.unresolved);
    let sig_vias: Vec<_> = res.vias.iter().filter(|v| v.net == "SIG").collect();
    let pwr_vias: Vec<_> = res.vias.iter().filter(|v| v.net == "VBUS").collect();
    assert!(sig_vias.len() >= 2, "SIG must drop >=2 vias");
    assert!(pwr_vias.len() >= 2, "VBUS must drop >=2 vias");
    for v in &sig_vias {
        assert_eq!(v.hole_nm, 200_000);
        assert_eq!(v.diameter_nm, 350_000);
    }
    for v in &pwr_vias {
        assert_eq!(v.hole_nm, 400_000);
        assert_eq!(v.diameter_nm, 800_000);
    }
    assert_eq!(res.verification.conflicts, Some(0));
}

#[test]
fn orthogonal_impedance_prevents_long_diagonal_slash_and_preserves_via_field() {
    // Cross-board 10mm x 8mm diagonal endpoints on a 2-layer board:
    // Previously, greedy 45° cost (14 < 20) & smooth::polish `max_cut` slashed an 8mm diagonal
    // across the entire middle of the board, fragmenting rectangular corridors and via fields.
    // With anisotropic H/V low-impedance waveguides + high-impedance long diagonals + capped chamfers,
    // NO diagonal segment may exceed 0.65 mm, leaving clean orthogonal trunks and full via space!
    let p_a = PointNm { x_nm: 0, y_nm: 0 };
    let p_b = PointNm { x_nm: 10_000_000, y_nm: 8_000_000 };
    let q_a = PointNm { x_nm: 0, y_nm: 8_000_000 };
    let q_b = PointNm { x_nm: 10_000_000, y_nm: 0 };
    let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 300_000, 300_000);
    let win = BoundsNm {
        min_x_nm: -2_000_000,
        min_y_nm: -2_000_000,
        max_x_nm: 12_000_000,
        max_y_nm: 10_000_000,
    };
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "A1".into(), net: "N1".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
            Pad3D { id: "A2".into(), net: "N1".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
            Pad3D { id: "B1".into(), net: "N2".into(), layer: 1, center: q_a, bounds: pad_box(q_a) },
            Pad3D { id: "B2".into(), net: "N2".into(), layer: 1, center: q_b, bounds: pad_box(q_b) },
        ],
        connections: vec![
            RouteConnection {
                id: "c1".into(), net: "N1".into(), from_layer: 1, to_layer: 1,
                from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
                priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "c2".into(), net: "N2".into(), from_layer: 1, to_layer: 1,
                from_pt: q_a, to_pt: q_b, from_bounds: pad_box(q_a), to_bounds: pad_box(q_b),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "both crossing nets must route cleanly: {:?}", res.unresolved);
    assert_eq!(res.verification.conflicts, Some(0));
    let mut max_diag_span_nm = 0i64;
    for t in &res.tracks {
        let dx = (t.b.x_nm - t.a.x_nm).abs();
        let dy = (t.b.y_nm - t.a.y_nm).abs();
        if dx > 0 && dy > 0 {
            max_diag_span_nm = max_diag_span_nm.max(dx.max(dy));
        }
    }
    assert!(
        max_diag_span_nm <= 650_000,
        "expected only crisp <=0.65mm corner chamfers (no long 45° diagonal slashes), got max diag span {} nm in {:?}",
        max_diag_span_nm,
        res.tracks
    );
}

#[test]
fn via_array_centerline_trough_keeps_trace_straight_horizontal() {
    // Two rows of through-hole via obstacles flanking y = 0 at y = +/- 1.2 mm.
    // The repulsive halos create a low-impedance straight trough right down y = 0.
    let p_a = PointNm { x_nm: -4_000_000, y_nm: 0 };
    let p_b = PointNm { x_nm: 4_000_000, y_nm: 0 };
    let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
    let mut obstacles = Vec::new();
    for &vx in &[-2_000_000i64, 0, 2_000_000] {
        for &vy in &[-1_200_000i64, 1_200_000] {
            obstacles.push(Obstacle3D {
                layer: 12,
                net: "GND".into(),
                bounds: mk_box(vx, vy, 300_000, 300_000),
            });
        }
    }
    let win = mk_box(0, 0, 5_500_000, 3_000_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles,
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "S".into(), net: "CLK".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
            Pad3D { id: "T".into(), net: "CLK".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
        ],
        connections: vec![RouteConnection {
            id: "c_clk".into(), net: "CLK".into(), from_layer: 1, to_layer: 1,
            from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
            priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty());
    assert_eq!(res.tracks.len(), 1, "expected 1 straight centerline trace through via array, got {:?}", res.tracks);
    assert_eq!(res.tracks[0].a.y_nm, 0);
    assert_eq!(res.tracks[0].b.y_nm, 0);
}

#[test]
fn parallel_track_hugging_keeps_adjacent_net_compact_without_diagonal_slicing() {
    // Existing horizontal trace along y = 0; a neighboring net at y = +0.45mm must hug cleanly
    // parallel along the low-impedance groove rather than drifting diagonally into open space.
    let p_a = PointNm { x_nm: -4_000_000, y_nm: 450_000 };
    let p_b = PointNm { x_nm: 4_000_000, y_nm: 450_000 };
    let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 200_000, 150_000);
    let win = mk_box(0, 0, 5_500_000, 3_500_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![SegmentObstacle3D {
            layer: 1,
            net: "BUS0".into(),
            width_nm: 200_000,
            a: PointNm { x_nm: -4_000_000, y_nm: 0 },
            b: PointNm { x_nm: 4_000_000, y_nm: 0 },
        }],
        pads: vec![
            Pad3D { id: "S".into(), net: "BUS1".into(), layer: 1, center: p_a, bounds: pad_box(p_a) },
            Pad3D { id: "T".into(), net: "BUS1".into(), layer: 1, center: p_b, bounds: pad_box(p_b) },
        ],
        connections: vec![RouteConnection {
            id: "c_bus1".into(), net: "BUS1".into(), from_layer: 1, to_layer: 1,
            from_pt: p_a, to_pt: p_b, from_bounds: pad_box(p_a), to_bounds: pad_box(p_b),
            priority: 15, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty());
    assert_eq!(res.verification.conflicts, Some(0));
    assert!(
        res.tracks.iter().all(|t| t.a.y_nm == t.b.y_nm && (t.a.y_nm - 450_000).abs() <= 150_000),
        "expected tightly hugged parallel horizontal track, got {:?}",
        res.tracks
    );
}

#[test]
fn steiner_branch_taps_existing_via_center_directly_without_skirt_pinch() {
    // Mirrors the MIN_U_Q3 via-skirt pinch regression:
    // Branch 1 connects P1(-6, 0) -> P2(+6, 0) across a Top blocker wall at x = +1.5mm (dropping a via),
    // and Branch 2 connects P3(0, -4.5) on Top into the same 3-pin net.
    // Branches must tap directly into an existing via center (or well outside its skirt), NEVER
    // forming a T-junction 0.1~0.5mm beside a same-net via ring!
    let p1 = PointNm { x_nm: -6_000_000, y_nm: 0 };
    let p2 = PointNm { x_nm: 6_000_000, y_nm: 0 };
    let p3 = PointNm { x_nm: 0, y_nm: -4_500_000 };
    let pad_box = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
    let win = mk_box(0, -1_500_000, 8_000_000, 5_000_000);
    let req = Route3DRequest {
        window: win,
        usable: win,
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![SegmentObstacle3D {
            layer: 1,
            net: "WALL".into(),
            width_nm: 250_000,
            a: PointNm { x_nm: 1_500_000, y_nm: -6_000_000 },
            b: PointNm { x_nm: 1_500_000, y_nm: 3_000_000 },
        }],
        pads: vec![
            Pad3D { id: "P1".into(), net: "MIN_U_Q3".into(), layer: 1, center: p1, bounds: pad_box(p1) },
            Pad3D { id: "P2".into(), net: "MIN_U_Q3".into(), layer: 1, center: p2, bounds: pad_box(p2) },
            Pad3D { id: "P3".into(), net: "MIN_U_Q3".into(), layer: 1, center: p3, bounds: pad_box(p3) },
        ],
        connections: vec![
            RouteConnection {
                id: "c_trunk".into(), net: "MIN_U_Q3".into(), from_layer: 1, to_layer: 1,
                from_pt: p1, to_pt: p2, from_bounds: pad_box(p1), to_bounds: pad_box(p2),
                priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "c_branch".into(), net: "MIN_U_Q3".into(), from_layer: 1, to_layer: 1,
                from_pt: p3, to_pt: p1, from_bounds: pad_box(p3), to_bounds: pad_box(p1),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(res.unresolved.is_empty(), "expected clean Steiner route: {:?}", res.unresolved);
    assert_eq!(res.verification.conflicts, Some(0));
    // Find all degree >= 3 T-junction vertices on same layer and verify NONE sit inside the via skirt (0 < d <= 0.55mm)!
    let mut degree_by_layer_pt: HashMap<(i32, PointNm), usize> = HashMap::new();
    for t in &res.tracks {
        *degree_by_layer_pt.entry((t.layer, t.a)).or_insert(0) += 1;
        *degree_by_layer_pt.entry((t.layer, t.b)).or_insert(0) += 1;
    }
    for (&(_, pt), &deg) in &degree_by_layer_pt {
        if deg < 3 {
            continue;
        }
        for v in &res.vias {
            let d = ((pt.x_nm - v.x_nm) as f64).hypot((pt.y_nm - v.y_nm) as f64);
            assert!(
                d == 0.0 || d > 550_000.0,
                "T-junction at {:?} pinches inside via skirt (dist={:.0} nm from via ({}, {}))",
                pt,
                d,
                v.x_nm,
                v.y_nm
            );
        }
    }
}

#[test]
fn full_100mm_board_preserves_4mil_grid_and_58mm_preserves_2mil() {
    let board_100 = BoundsNm {
        min_x_nm: 0,
        min_y_nm: -80_000_000,
        max_x_nm: 100_000_000,
        max_y_nm: 0,
    };
    let g100 = VoxelGrid3D::new(board_100, 50_800, vec![1, 2]).unwrap();
    assert!(
        g100.grid_nm <= 101_600,
        "100x80mm full board must keep <= 4 mil (101.6 um) grid, got {} nm",
        g100.grid_nm
    );
    let mid_58 = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 58_000_000,
        max_y_nm: 58_000_000,
    };
    let g58 = VoxelGrid3D::new(mid_58, 50_800, vec![1, 2]).unwrap();
    assert_eq!(g58.grid_nm, 50_800, "58x58mm intermediate window must keep full 2 mil (50.8 um) grid");
}
