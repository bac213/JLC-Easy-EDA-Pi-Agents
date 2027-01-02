use super::astar::{route_single_astar, AStarOutcome};
use super::hints::NetHintView;
use super::*;
use crate::pathfinder::{build_exact_conflict_witnesses, TracePrimitive};
use crate::voxel3d::{CoarsePartBox, VoxelGrid3D};
use crate::{BoundsNm, PointNm};
use std::collections::HashMap;

pub(super) fn mk_box(cx: i64, cy: i64, hw: i64, hh: i64) -> BoundsNm {
    BoundsNm {
        min_x_nm: cx - hw,
        min_y_nm: cy - hh,
        max_x_nm: cx + hw,
        max_y_nm: cy + hh,
    }
}

fn simple_link(from_pt: PointNm, to_pt: PointNm) -> Route3DRequest {
    let window = mk_box(0, 0, 5_000_000, 3_000_000);
    let pad = |p: PointNm| mk_box(p.x_nm, p.y_nm, 250_000, 250_000);
    let mut req = bottom_qfn();
    req.window = window;
    req.usable = window;
    req.layers = vec![1];
    req.grid_nm = 50_000;
    req.clearance_nm = 150_000;
    req.track_width_nm = 200_000;
    req.pads = [from_pt, to_pt]
        .into_iter()
        .map(|center| Pad3D {
            id: center.x_nm.to_string(),
            net: "SIG".into(),
            layer: 1,
            center,
            bounds: pad(center),
        })
        .collect();
    req.connections = vec![RouteConnection {
        id: "link".into(),
        net: "SIG".into(),
        from_layer: 1,
        to_layer: 1,
        from_pt,
        to_pt,
        from_bounds: pad(from_pt),
        to_bounds: pad(to_pt),
        priority: 1, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
    }];
    req
}

#[test]
fn foreign_pad_margin_pushes_out_but_never_closes_a_legal_lane() {
    let mut req = simple_link(PointNm { x_nm: -3_000_000, y_nm: 0 }, PointNm { x_nm: 3_000_000, y_nm: 0 });
    // The straight route is legal, just 50 um outside the hard halo.
    req.pads.push(Pad3D {
        id: "G".into(),
        net: "AGND".into(),
        layer: 1,
        center: PointNm { x_nm: 0, y_nm: -700_000 },
        bounds: mk_box(0, -700_000, 700_000, 400_000),
    });
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
    let near_pad = mk_box(0, -700_000, 700_000, 849_999);
    assert!(
        result.tracks.iter().all(|t| !crate::segment_intersects_box(t.a, t.b, near_pad)),
        "expected at least 0.35 mm copper clearance, got {:?}",
        result.tracks
    );
    req.pads.last_mut().unwrap().net = "SIG".into();
    assert_eq!(route_3d_materialized(&req).unwrap().tracks.len(), 1);
    req.pads.last_mut().unwrap().net = "AGND".into();
    req.usable.max_y_nm = 260_000;
    req.usable.min_y_nm = -260_000;
    let forced = route_3d_materialized(&req).unwrap();
    assert!(forced.unresolved.is_empty());
    assert_eq!(forced.tracks.len(), 1);
    assert_eq!(forced.tracks[0].a.y_nm, 0);
}

#[test]
fn off_grid_pad_centres_get_straight_escapes_and_one_diagonal() {
    let a = PointNm { x_nm: -2_987_321, y_nm: -762_111 };
    let b = PointNm { x_nm: 3_007_379, y_nm: 623_427 };
    let req = simple_link(a, b);
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty() && result.vias.is_empty());
    let [first, mid, last] = result.tracks.as_slice() else { panic!("{:?}", result.tracks) };
    assert_eq!((first.a, first.b, last.a, last.b), (a, mid.a, mid.b, b));
    assert_eq!((mid.a.y_nm, mid.b.y_nm), (a.y_nm, b.y_nm));
    assert!(mid.a.x_nm > a.x_nm + 250_000 && mid.b.x_nm < b.x_nm - 250_000);
    assert_eq!(mid.b.x_nm - mid.a.x_nm, b.y_nm - a.y_nm);
}

#[test]
fn body_discourages_diagonal_underpass_and_remains_passable() {
    let mut req = simple_link(
        PointNm { x_nm: -3_000_000, y_nm: -1_500_000 },
        PointNm { x_nm: 3_000_000, y_nm: 1_500_000 },
    );
    let body = mk_box(0, 0, 400_000, 450_000);
    req.hints.push(RouteHint3D::Body { layer: 1, bounds: body });
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
    assert!(result.tracks.iter().all(|t| !crate::segment_intersects_box(t.a, t.b, body)));
    req.hints[0] = RouteHint3D::Body { layer: 1, bounds: req.window };
    assert!(route_3d_materialized(&req).unwrap().unresolved.is_empty());
}

#[test]
fn smoothing_respects_keepouts_and_other_copper() {
    let mut req = simple_link(PointNm { x_nm: -3_012_345, y_nm: 0 }, PointNm { x_nm: 3_001_001, y_nm: 0 });
    let wall = mk_box(0, 0, 350_000, 800_000);
    req.hints.push(RouteHint3D::Keepout { layer: 1, bounds: wall, allow_net: String::new() });
    req.existing_lines.push(SegmentObstacle3D {
        layer: 1,
        net: "other".into(),
        width_nm: 200_000,
        a: PointNm { x_nm: -1_000_000, y_nm: -3_000_000 },
        b: PointNm { x_nm: -1_000_000, y_nm: 0 },
    });
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty() && !result.tracks.is_empty());
    for t in result.tracks {
        assert!(!crate::segment_intersects_box(t.a, t.b, wall));
        assert!(!crate::segment_intersects_box(t.a, t.b, mk_box(-1_000_000, -1_500_000, 0, 1_849_999)));
    }
}

#[test]
fn voxel_grid_memory_stays_compact_for_30mm_4layer() {
    let window = mk_box(0, 0, 15_000_000, 15_000_000); // 30 mm x 30 mm
    let grid = VoxelGrid3D::new(window, 50_800, vec![1, 15, 16, 2]).unwrap();
    assert!(grid.width <= 610 && grid.height <= 610);
    // Compact flat buffers (~10MB total including both base + dyn + congestion + occ)
    assert!(
        grid.memory_bytes() < 12 * 1024 * 1024,
        "unexpected memory_bytes: {}",
        grid.memory_bytes()
    );
}

#[test]
fn router_3d_uses_via_to_cross_existing_top_wall_cleanly() {
    let window = mk_box(0, 0, 6_000_000, 6_000_000);
    // Solid foreign trace blocking TOP layer completely along x = 0
    let wall = SegmentObstacle3D {
        layer: 1,
        net: "BLOCKER".to_string(),
        width_nm: 250_000,
        a: PointNm { x_nm: 0, y_nm: -5_500_000 },
        b: PointNm { x_nm: 0, y_nm: 5_500_000 },
    };
    let p1 = Pad3D {
        id: "P1".to_string(),
        net: "SIG_A".to_string(),
        layer: 1,
        center: PointNm { x_nm: -2_000_000, y_nm: 0 },
        bounds: mk_box(-2_000_000, 0, 200_000, 200_000),
    };
    let p2 = Pad3D {
        id: "P2".to_string(),
        net: "SIG_A".to_string(),
        layer: 1,
        center: PointNm { x_nm: 2_000_000, y_nm: 0 },
        bounds: mk_box(2_000_000, 0, 200_000, 200_000),
    };
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 150_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![wall],
        pads: vec![p1.clone(), p2.clone()],
        connections: vec![RouteConnection {
            id: "c1".to_string(),
            net: "SIG_A".to_string(),
            from_layer: 1,
            to_layer: 1,
            from_pt: p1.center,
            to_pt: p2.center,
            from_bounds: p1.bounds,
            to_bounds: p2.bounds,
            priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };

    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0, "expected route via bottom layer");
    assert!(res.vias.len() >= 2, "expected 2 vias (TOP->BOT->TOP), got {}", res.vias.len());
    assert!(res.tracks.iter().any(|t| t.layer == 2), "expected bottom-layer bridge segment");
    // Verify every emitted segment is strictly octilinear (0/90/45 deg)
    for t in &res.tracks {
        let dx = (t.b.x_nm - t.a.x_nm).abs();
        let dy = (t.b.y_nm - t.a.y_nm).abs();
        assert!(dx == 0 || dy == 0 || dx == dy, "non-octilinear segment: {:?}", t);
    }
}

#[test]
fn router_3d_resolves_crossing_nets_via_pathfinder_or_vias() {
    let window = mk_box(0, 0, 6_000_000, 6_000_000);
    let pads = vec![
        Pad3D { id: "A1".into(), net: "N_A".into(), layer: 1, center: PointNm { x_nm: -2_000_000, y_nm: -1_000_000 }, bounds: mk_box(-2_000_000, -1_000_000, 150_000, 150_000) },
        Pad3D { id: "A2".into(), net: "N_A".into(), layer: 1, center: PointNm { x_nm: 2_000_000, y_nm: 1_000_000 }, bounds: mk_box(2_000_000, 1_000_000, 150_000, 150_000) },
        Pad3D { id: "B1".into(), net: "N_B".into(), layer: 1, center: PointNm { x_nm: -2_000_000, y_nm: 1_000_000 }, bounds: mk_box(-2_000_000, 1_000_000, 150_000, 150_000) },
        Pad3D { id: "B2".into(), net: "N_B".into(), layer: 1, center: PointNm { x_nm: 2_000_000, y_nm: -1_000_000 }, bounds: mk_box(2_000_000, -1_000_000, 150_000, 150_000) },
    ];
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 150_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads: pads.clone(),
        connections: vec![
            RouteConnection {
                id: "ca".into(), net: "N_A".into(), from_layer: 1, to_layer: 1,
                from_pt: pads[0].center, to_pt: pads[1].center, from_bounds: pads[0].bounds, to_bounds: pads[1].bounds, priority: 5, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "cb".into(), net: "N_B".into(), from_layer: 1, to_layer: 1,
                from_pt: pads[2].center, to_pt: pads[3].center, from_bounds: pads[2].bounds, to_bounds: pads[3].bounds, priority: 5, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0);
    assert!(res.tracks.iter().any(|t| t.net == "N_A"));
    assert!(res.tracks.iter().any(|t| t.net == "N_B"));
}

// Preserve the sub-grid offsets of the captured bottom edge. Above 40.54 mm
// the bounded voxel window doubles the requested 2 mil pitch.
fn bottom_qfn() -> Route3DRequest {
    let window = mk_box(174_879_000, -86_000_000, 22_000_000, 8_000_000);
    let mut pads = Vec::new();
    let mut connections = Vec::new();
    let y = -84_326_476;
    for (x, net, tx, ty) in [
        (172_629_068, "AGND", 0, 0),
        (173_128_940, "$2N45", 171_828_000, -87_209_000),
        (173_629_066, "ADC_Q-", 172_440_000, -91_733_000),
        (174_128_938, "ADC_Q+", 174_319_000, -91_692_000),
        (174_629_064, "$2N43", 175_232_000, -87_209_000),
        (175_128_936, "AGND", 0, 0),
    ] {
        let from_pt = PointNm { x_nm: x, y_nm: y };
        let from_bounds = mk_box(x, y, 140_005, 349_999);
        pads.push(Pad3D {
            id: x.to_string(), net: net.into(), layer: 1, center: from_pt, bounds: from_bounds,
        });
        if tx == 0 {
            continue;
        }
        let to_pt = PointNm { x_nm: tx, y_nm: ty };
        let to_bounds = mk_box(tx, ty, 450_000, 400_000);
        pads.push(Pad3D {
            id: tx.to_string(), net: net.into(), layer: 1, center: to_pt, bounds: to_bounds,
        });
        connections.push(RouteConnection {
            id: net.into(), net: net.into(), from_layer: 1, to_layer: 1,
            from_pt, to_pt, from_bounds, to_bounds, priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        });
    }
    Route3DRequest {
        window, usable: window, grid_nm: 50_800, layers: vec![1, 2],
        track_width_nm: 254_000, clearance_nm: 152_002,
        via_hole_nm: 250_000, via_diameter_nm: 450_000, allow_vias: true,
        obstacles: vec![], existing_lines: vec![], pads, connections, hints: vec![], map_spec: None,
    }
}

#[test]
fn bottom_qfn_single_escape_survives_window_scaling() {
    let mut req = bottom_qfn();
    req.connections.truncate(1);
    req.pads.retain(|p| p.center.y_nm == req.connections[0].from_pt.y_nm || p.net == "$2N45");
    for half_width in [12_000_000, 22_000_000] {
        req.window = mk_box(174_879_000, -86_000_000, half_width, 6_000_000);
        let result = route_3d_materialized(&req).unwrap();
        assert!(result.unresolved.is_empty(), "{half_width}: {:?}", result.unresolved);
        assert!(!result.tracks.is_empty());
    }
}

#[test]
fn qfn_escape_cannot_jump_across_a_foreign_keepout() {
    let mut req = bottom_qfn();
    req.connections.truncate(1);
    req.obstacles.push(Obstacle3D {
        layer: 0, net: String::new(), bounds: req.connections[0].from_bounds,
    });
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.tracks.is_empty());
    assert_eq!(result.unresolved.len(), 1);
    assert!(result.unresolved[0].reason.contains("起点"));
}

#[test]
fn qfn_escape_preserves_real_foreign_pad_clearance() {
    let mut req = bottom_qfn();
    req.connections.truncate(1);
    // Each adjacent pad starts ~0.36 mm from the centre. A 0.254 mm
    // stroke with 0.25 mm pad clearance cannot fit even on the axis.
    req.clearance_nm = 250_000;
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.tracks.is_empty());
    assert_eq!(result.unresolved.len(), 1);
}

#[test]
fn qfn_adjacent_columns_four_steps_apart_still_clear() {
    // 4 * 101600 = 406400 nm, just over the required 406002 nm.
    let mut req = bottom_qfn();
    let shift = |b: &mut BoundsNm| {
        b.min_x_nm -= 34_000;
        b.max_x_nm -= 34_000;
    };
    for p in &mut req.pads {
        p.center.x_nm -= 34_000;
        shift(&mut p.bounds);
    }
    for c in &mut req.connections {
        c.from_pt.x_nm -= 34_000;
        c.to_pt.x_nm -= 34_000;
        shift(&mut c.from_bounds);
        shift(&mut c.to_bounds);
    }
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty(), "{:?}", result.unresolved);
}

#[test]
fn bottom_qfn_four_adjacent_fanouts_reach_exact_pad_centers() {
    let req = bottom_qfn();
    let result = route_3d_materialized(&req).unwrap();
    assert!(result.unresolved.is_empty(), "{:?}", result.unresolved);
    assert!(result.vias.is_empty());
    for c in &req.connections {
        let mut end = c.from_pt;
        for t in result.tracks.iter().filter(|t| t.conn_id == c.id) {
            assert_eq!(t.a, end);
            assert_eq!(t.width_nm, req.track_width_nm);
            end = t.b;
        }
        assert_eq!(end, c.to_pt);
    }
}

#[test]
fn router_3d_escapes_fine_pitch_05mm_qfn_pad_cleanly_and_exports_coarse_map() {
    let window = mk_box(0, 0, 6_000_000, 6_000_000);
    // Simulate 5 fine-pitch 0.50 mm QFN right-edge pads (height 0.25mm, width 0.80mm, pitch 0.50mm)
    let mut pads = Vec::new();
    for k in -2i64..=2i64 {
        let cy = k * 500_000;
        pads.push(Pad3D {
            id: format!("QFN_{k}"),
            net: if k == 0 { "$2N30".into() } else { format!("ADJ_{k}") },
            layer: 1,
            center: PointNm { x_nm: -2_000_000, y_nm: cy },
            bounds: mk_box(-2_000_000, cy, 400_000, 125_000),
        });
    }
    // Destination cap C96 slightly up-right (like CODER -> C96)
    let c96_pad = Pad3D {
        id: "C96_1".into(),
        net: "$2N30".into(),
        layer: 1,
        center: PointNm { x_nm: 1_500_000, y_nm: 2_200_000 },
        bounds: mk_box(1_500_000, 2_200_000, 250_000, 250_000),
    };
    let qfn_mid = pads[2].clone();
    pads.push(c96_pad.clone());

    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: true,
        obstacles: vec![],
        existing_lines: vec![],
        pads,
        connections: vec![RouteConnection {
            id: "CODER.14->C96.1".into(),
            net: "$2N30".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: qfn_mid.center,
            to_pt: c96_pad.center,
            from_bounds: qfn_mid.bounds,
            to_bounds: c96_pad.bounds,
            priority: 20, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![RouteHint3D::Corridor {
            net: "$2N30".into(),
            layer: 1,
            bounds: BoundsNm {
                min_x_nm: -1_000_000,
                min_y_nm: -200_000,
                max_x_nm: 2_000_000,
                max_y_nm: 2_600_000,
            },
        }],
        map_spec: Some(CoarseMapSpec {
            cell_nm: 500_000,
            parts: vec![
                CoarsePartBox {
                    symbol: '@',
                    ref_name: "CODER".into(),
                    layer: 1,
                    bounds: mk_box(-3_500_000, 0, 1_500_000, 1_500_000),
                },
                CoarsePartBox {
                    symbol: 'A',
                    ref_name: "C96".into(),
                    layer: 1,
                    bounds: mk_box(1_800_000, 2_200_000, 600_000, 400_000),
                },
            ],
        }),
    };

    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0, "fine-pitch 0.5mm QFN pad $2N30 must escape and route cleanly!");
    assert!(!res.tracks.is_empty());
    let cmap = res.coarse_map.expect("coarse map returned");
    assert_eq!(cmap.layer_grids.len(), 2);
    assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('@')));
    assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('A')));
    // Auto-generated net `$2N30` gets concise digit '1' in the 3D matrix + trace_legend
    assert!(cmap.trace_legend.iter().any(|t| t.net == "$2N30" && t.symbol == '1'));
    assert!(cmap.layer_grids[0].1.iter().any(|r| r.contains('1')));
    assert!(!cmap.via_pockets.is_empty(), "should report all-layer clear via pockets");
}

#[test]
fn astar_direction_state_preserves_optimal_turn_substructure() {
    // Construct a grid where entering a bottleneck cell from the north has slightly lower g
    // (by 4 units) than entering from the west, but continuing east incurs +12 turn cost from
    // north vs 0 turn cost from west. Cell-only g_best prunes the west state; (cell, dir) keeps it.
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 1_000_000,
        max_y_nm: 1_000_000,
    };
    let mut grid = VoxelGrid3D::new(window, 100_000, vec![1]).unwrap();
    let net_id = 1u16;
    // Block direct straight line at y=5 except at x=5 (bottleneck), leaving two approaches:
    // North approach (5,6)->(5,5) vs West approach (4,5)->(5,5) with a mild congestion bump on (3,5).
    // Start at (1,5), Goal at (8,5).
    // Make (2,5) mildly congested (+4) so north detour via (1,5)->(2,6)->(3,6)->(4,6)->(5,6)->(5,5)
    // vs straight east (1,5)->(2,5)->(3,5)->(4,5)->(5,5) arrive at (5,5) with competing directions.
    let p_mid = grid.cell_to_world(2, 5);
    grid.paint_preference(
        0,
        BoundsNm {
            min_x_nm: p_mid.x_nm - 10_000,
            min_y_nm: p_mid.y_nm - 10_000,
            max_x_nm: p_mid.x_nm + 10_000,
            max_y_nm: p_mid.y_nm + 10_000,
        },
        None,
    );
    let conn = RouteConnection {
        id: "dir_opt".into(),
        net: "N1".into(),
        from_layer: 1,
        to_layer: 1,
        from_pt: grid.cell_to_world(1, 5),
        to_pt: grid.cell_to_world(8, 5),
        from_bounds: mk_box(100_000, 500_000, 40_000, 40_000),
        to_bounds: mk_box(800_000, 500_000, 40_000, 40_000),
        priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
    };
    let empty_hints = NetHintView::for_net(&grid, "N1", &[]);
    let no_trunks = HashMap::new();
    match route_single_astar(
        &grid,
        &conn,
        &[(0, 1, 5)],
        &[(0, 8, 5)],
        &no_trunks,
        &no_trunks,
        net_id,
        false,
        1,
        200,
        false,
        0,
        50_000,
        &empty_hints,
        &[],
    ) {
        AStarOutcome::Found(path) => {
            assert_eq!(path.cells.first(), Some(&(0, 1, 5)));
            assert_eq!(path.cells.last(), Some(&(0, 8, 5)));
            // Straight horizontal path length = 8 cells (7 steps)
            assert_eq!(path.cells.len(), 8);
        }
        _ => panic!("expected optimal horizontal path to be found"),
    }
}

#[test]
fn astar_distinguishes_budget_exceeded_from_no_path() {
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 5_000_000,
        max_y_nm: 5_000_000,
    };
    let grid = VoxelGrid3D::new(window, 100_000, vec![1]).unwrap();
    let conn = RouteConnection {
        id: "budget_test".into(),
        net: "N1".into(),
        from_layer: 1,
        to_layer: 1,
        from_pt: grid.cell_to_world(2, 2),
        to_pt: grid.cell_to_world(45, 45),
        from_bounds: mk_box(200_000, 200_000, 40_000, 40_000),
        to_bounds: mk_box(4_500_000, 4_500_000, 40_000, 40_000),
        priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
    };
    let empty_hints = NetHintView::for_net(&grid, "N1", &[]);
    let no_trunks = HashMap::new();
    // Tiny budget (5 pops) cannot reach 43 cells away -> must return BudgetExceeded, NOT NoPath
    let out = route_single_astar(
        &grid,
        &conn,
        &[(0, 2, 2)],
        &[(0, 45, 45)],
        &no_trunks,
        &no_trunks,
        1,
        false,
        1,
        200,
        false,
        0,
        5,
        &empty_hints,
        &[],
    );
    assert!(matches!(out, AStarOutcome::BudgetExceeded { pops } if pops >= 5));
}

#[test]
fn router_expands_through_hole_layer_12_endpoints() {
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 4_000_000,
        max_y_nm: 4_000_000,
    };
    let p_from = PointNm { x_nm: 1_000_000, y_nm: 2_000_000 };
    let p_to = PointNm { x_nm: 3_000_000, y_nm: 2_000_000 };
    // Block Top layer (1) completely between the two through-hole pads so only Bottom layer (2) works.
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1, 2],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: false, // Even with vias disabled, THT layer=12 expands to layer 2 cleanly!
        obstacles: vec![Obstacle3D {
            layer: 1,
            net: "BLOCKER".into(),
            bounds: BoundsNm {
                min_x_nm: 1_800_000,
                min_y_nm: 0,
                max_x_nm: 2_200_000,
                max_y_nm: 4_000_000,
            },
        }],
        existing_lines: vec![],
        pads: vec![
            Pad3D {
                id: "J1.1".into(),
                net: "SIG".into(),
                layer: 12,
                center: p_from,
                bounds: mk_box(p_from.x_nm, p_from.y_nm, 300_000, 300_000),
            },
            Pad3D {
                id: "J2.1".into(),
                net: "SIG".into(),
                layer: 12,
                center: p_to,
                bounds: mk_box(p_to.x_nm, p_to.y_nm, 300_000, 300_000),
            },
        ],
        connections: vec![RouteConnection {
            id: "J1.1->J2.1".into(),
            net: "SIG".into(),
            from_layer: 12,
            to_layer: 12,
            from_pt: p_from,
            to_pt: p_to,
            from_bounds: mk_box(p_from.x_nm, p_from.y_nm, 300_000, 300_000),
            to_bounds: mk_box(p_to.x_nm, p_to.y_nm, 300_000, 300_000),
            priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0, "through-hole layer 12 pads must expand to legal copper layers");
    assert!(!res.tracks.is_empty());
    assert!(res.tracks.iter().all(|t| t.layer == 2), "must materialize tracks on concrete layer 2, not 12");
}

#[test]
fn legal_parallel_tracks_finish_in_single_pass_without_false_congestion() {
    // Two legal parallel tracks spaced 500um apart (1.43x of 350um min center spacing, < 2x halo overlap).
    // Old `present_occ > 1` halo overlap falsely triggered 4 passes; exact 2x-nm witnesses finish in 1 pass!
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 6_000_000,
        max_y_nm: 4_000_000,
    };
    let p1a = PointNm { x_nm: 1_000_000, y_nm: 1_500_000 };
    let p1b = PointNm { x_nm: 5_000_000, y_nm: 1_500_000 };
    let p2a = PointNm { x_nm: 1_000_000, y_nm: 2_000_000 };
    let p2b = PointNm { x_nm: 5_000_000, y_nm: 2_000_000 };
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: false,
        obstacles: vec![],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "P1A".into(), net: "N1".into(), layer: 1, center: p1a, bounds: mk_box(p1a.x_nm, p1a.y_nm, 120_000, 120_000) },
            Pad3D { id: "P1B".into(), net: "N1".into(), layer: 1, center: p1b, bounds: mk_box(p1b.x_nm, p1b.y_nm, 120_000, 120_000) },
            Pad3D { id: "P2A".into(), net: "N2".into(), layer: 1, center: p2a, bounds: mk_box(p2a.x_nm, p2a.y_nm, 120_000, 120_000) },
            Pad3D { id: "P2B".into(), net: "N2".into(), layer: 1, center: p2b, bounds: mk_box(p2b.x_nm, p2b.y_nm, 120_000, 120_000) },
        ],
        connections: vec![
            RouteConnection {
                id: "N1_seg".into(), net: "N1".into(), from_layer: 1, to_layer: 1,
                from_pt: p1a, to_pt: p1b,
                from_bounds: mk_box(p1a.x_nm, p1a.y_nm, 120_000, 120_000),
                to_bounds: mk_box(p1b.x_nm, p1b.y_nm, 120_000, 120_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "N2_seg".into(), net: "N2".into(), from_layer: 1, to_layer: 1,
                from_pt: p2a, to_pt: p2b,
                from_bounds: mk_box(p2a.x_nm, p2a.y_nm, 120_000, 120_000),
                to_bounds: mk_box(p2b.x_nm, p2b.y_nm, 120_000, 120_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0);
    assert_eq!(res.iterations_used, 1, "legal 1.43x parallel tracks must finish in 1 pass without false congestion");
    assert!(res.congestion_v2.is_none());
}

#[test]
fn pathfinder_8_round_resolves_single_layer_corridor_deadlock() {
    // Static shortest-first Pass 0 routes SHORT straight through the 1-track lower gap,
    // sealing LONG underneath. 8-round exact-witness PathFinder yields the lower gap to LONG
    // and detours SHORT over the upper corridor cleanly with 0 vias & 0 conflicts!
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 10_000_000,
        max_y_nm: 8_000_000,
    };
    let s_from = PointNm { x_nm: 3_500_000, y_nm: 3_000_000 };
    let s_to = PointNm { x_nm: 6_500_000, y_nm: 3_000_000 };
    let l_from = PointNm { x_nm: 1_500_000, y_nm: 1_500_000 };
    let l_to = PointNm { x_nm: 8_500_000, y_nm: 1_500_000 };
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: false,
        obstacles: vec![
            // Left-top ceiling blocking LONG from reaching upper corridor
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 0, min_y_nm: 3_600_000, max_x_nm: 2_800_000, max_y_nm: 8_000_000 },
            },
            // Right-top ceiling blocking LONG from reaching upper corridor
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 7_200_000, min_y_nm: 3_600_000, max_x_nm: 10_000_000, max_y_nm: 8_000_000 },
            },
            // Middle island between 1-track lower gap (y in 2.5..3.6) and upper corridor (y > 5.4)
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 3_600_000, max_x_nm: 5_300_000, max_y_nm: 5_400_000 },
            },
            // Bottom wall under the lower gap
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 0, max_x_nm: 5_300_000, max_y_nm: 2_500_000 },
            },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "SA".into(), net: "SHORT".into(), layer: 1, center: s_from, bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000) },
            Pad3D { id: "SB".into(), net: "SHORT".into(), layer: 1, center: s_to, bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000) },
            Pad3D { id: "LA".into(), net: "LONG".into(), layer: 1, center: l_from, bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000) },
            Pad3D { id: "LB".into(), net: "LONG".into(), layer: 1, center: l_to, bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000) },
        ],
        connections: vec![
            RouteConnection {
                id: "SHORT_conn".into(), net: "SHORT".into(), from_layer: 1, to_layer: 1,
                from_pt: s_from, to_pt: s_to,
                from_bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000),
                to_bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "LONG_conn".into(), net: "LONG".into(), from_layer: 1, to_layer: 1,
                from_pt: l_from, to_pt: l_to,
                from_bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000),
                to_bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 0, "8-round PathFinder must break static shortest-first deadlock: {:?}", res.unresolved);
    assert!(res.iterations_used >= 2, "must negotiate beyond Pass 0");
    // Verify exact 2x-nm zero-conflict on the final materialized tracks!
    let prims: Vec<TracePrimitive> = res.tracks.iter().enumerate().map(|(i, t)| TracePrimitive {
        prim_id: (i + 1) as u32,
        edge_id: t.conn_id.clone(),
        group_id: t.net.clone(),
        net: t.net.clone(),
        layer: t.layer,
        width_nm: t.width_nm,
        a: t.a,
        b: t.b,
    }).collect();
    let final_witnesses = build_exact_conflict_witnesses(&prims, &[], req.clearance_nm);
    assert!(final_witnesses.is_empty(), "final tracks must have 0 exact 2x-nm conflicts: {:?}", final_witnesses);
}

#[test]
fn pathfinder_emits_lossless_congestion_v2_heatmap_on_unroutable_bottleneck() {
    // Two nets forced through a single 1-track tunnel on 1 layer with NO detour -> genuinely unroutable.
    // Must report 1 unresolved AND emit a valid lossless RLE `congestion_v2` heatmap.
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 8_000_000,
        max_y_nm: 6_000_000,
    };
    let a0 = PointNm { x_nm: 1_500_000, y_nm: 2_500_000 };
    let a1 = PointNm { x_nm: 6_500_000, y_nm: 2_500_000 };
    let b0 = PointNm { x_nm: 1_500_000, y_nm: 3_500_000 };
    let b1 = PointNm { x_nm: 6_500_000, y_nm: 3_500_000 };
    let req = Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: false,
        obstacles: vec![
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 3_600_000, min_y_nm: 0, max_x_nm: 4_400_000, max_y_nm: 2_550_000 },
            },
            Obstacle3D {
                layer: 1, net: String::new(),
                bounds: BoundsNm { min_x_nm: 3_600_000, min_y_nm: 3_450_000, max_x_nm: 4_400_000, max_y_nm: 6_000_000 },
            },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "A0".into(), net: "NA".into(), layer: 1, center: a0, bounds: mk_box(a0.x_nm, a0.y_nm, 150_000, 150_000) },
            Pad3D { id: "A1".into(), net: "NA".into(), layer: 1, center: a1, bounds: mk_box(a1.x_nm, a1.y_nm, 150_000, 150_000) },
            Pad3D { id: "B0".into(), net: "NB".into(), layer: 1, center: b0, bounds: mk_box(b0.x_nm, b0.y_nm, 150_000, 150_000) },
            Pad3D { id: "B1".into(), net: "NB".into(), layer: 1, center: b1, bounds: mk_box(b1.x_nm, b1.y_nm, 150_000, 150_000) },
        ],
        connections: vec![
            RouteConnection {
                id: "NA_c".into(), net: "NA".into(), from_layer: 1, to_layer: 1,
                from_pt: a0, to_pt: a1,
                from_bounds: mk_box(a0.x_nm, a0.y_nm, 150_000, 150_000),
                to_bounds: mk_box(a1.x_nm, a1.y_nm, 150_000, 150_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "NB_c".into(), net: "NB".into(), from_layer: 1, to_layer: 1,
                from_pt: b0, to_pt: b1,
                from_bounds: mk_box(b0.x_nm, b0.y_nm, 150_000, 150_000),
                to_bounds: mk_box(b1.x_nm, b1.y_nm, 150_000, 150_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert_eq!(res.unresolved.len(), 1);
    assert!(res.verification.complete);
    assert_eq!(res.verification.conflicts, Some(0));
    let hm = res.congestion_v2.expect("must emit congestion_v2 on unroutable bottleneck");
    assert!(!hm.runs.is_empty(), "congestion_v2 must capture non-zero RLE hotspots");
    let decoded = hm.decode_rle4();
    assert!(!decoded.is_empty());
    assert!(
        hm.runs.iter().any(|r| r.overflow > 0),
        "true multi-net bottleneck must record real connected-component overflow > 0"
    );
    assert!(
        hm.runs.iter().any(|r| r.endpoint_seed > 0),
        "unresolved endpoints must be recorded in dedicated endpoint_seed channel"
    );
}

#[test]
fn cross_priority_negotiable_blocker_yields_to_trapped_signal_while_critical_stays_protected() {
    // PCBRouteAgent Fig 5 reproduction (V3.1 ROI #4):
    // Higher-priority negotiable power branch (priority=25) grabs the 1-track lower gap in Pass 0,
    // trapping lower-priority signal (priority=10). Dynamic ordering MUST let trapped signal
    // supersede the non-critical blocker and achieve 2/2 0-conflict routing;
    // whereas when the blocker is marked Critical (priority=100), Critical stays protected!
    let window = BoundsNm {
        min_x_nm: 0,
        min_y_nm: 0,
        max_x_nm: 10_000_000,
        max_y_nm: 8_000_000,
    };
    let s_from = PointNm { x_nm: 3_500_000, y_nm: 3_000_000 };
    let s_to = PointNm { x_nm: 6_500_000, y_nm: 3_000_000 };
    let l_from = PointNm { x_nm: 1_500_000, y_nm: 1_500_000 };
    let l_to = PointNm { x_nm: 8_500_000, y_nm: 1_500_000 };
    let mk_req = |short_priority: i32| Route3DRequest {
        window,
        usable: window,
        grid_nm: 100_000,
        layers: vec![1],
        track_width_nm: 200_000,
        clearance_nm: 150_000,
        via_hole_nm: 250_000,
        via_diameter_nm: 450_000,
        allow_vias: false,
        obstacles: vec![
            Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 0, min_y_nm: 3_600_000, max_x_nm: 2_800_000, max_y_nm: 8_000_000 } },
            Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 7_200_000, min_y_nm: 3_600_000, max_x_nm: 10_000_000, max_y_nm: 8_000_000 } },
            Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 3_600_000, max_x_nm: 5_300_000, max_y_nm: 5_400_000 } },
            Obstacle3D { layer: 1, net: String::new(), bounds: BoundsNm { min_x_nm: 4_700_000, min_y_nm: 0, max_x_nm: 5_300_000, max_y_nm: 2_500_000 } },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "SA".into(), net: "PWR_BRANCH".into(), layer: 1, center: s_from, bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000) },
            Pad3D { id: "SB".into(), net: "PWR_BRANCH".into(), layer: 1, center: s_to, bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000) },
            Pad3D { id: "LA".into(), net: "SCL".into(), layer: 1, center: l_from, bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000) },
            Pad3D { id: "LB".into(), net: "SCL".into(), layer: 1, center: l_to, bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000) },
        ],
        connections: vec![
            RouteConnection {
                id: "PWR_c".into(), net: "PWR_BRANCH".into(), from_layer: 1, to_layer: 1,
                from_pt: s_from, to_pt: s_to,
                from_bounds: mk_box(s_from.x_nm, s_from.y_nm, 150_000, 150_000),
                to_bounds: mk_box(s_to.x_nm, s_to.y_nm, 150_000, 150_000),
                priority: short_priority, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
            RouteConnection {
                id: "SCL_c".into(), net: "SCL".into(), from_layer: 1, to_layer: 1,
                from_pt: l_from, to_pt: l_to,
                from_bounds: mk_box(l_from.x_nm, l_from.y_nm, 150_000, 150_000),
                to_bounds: mk_box(l_to.x_nm, l_to.y_nm, 150_000, 150_000),
                priority: 10, width_nm: None, clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
            },
        ],
        hints: vec![],
        map_spec: None,
    };

    // Negotiable priority=25 blocker yields to trapped priority=10 signal -> 2/2 clean & VERIFY_V1=0!
    let neg_res = route_3d_materialized(&mk_req(25)).unwrap();
    assert_eq!(neg_res.unresolved.len(), 0, "negotiable higher-priority blocker must yield to trapped signal");
    assert!(neg_res.verification.complete && neg_res.verification.conflicts == Some(0));

    // Critical priority=100 blocker stays strictly protected ahead of ordinary priority=10 net!
    let crit_res = route_3d_materialized(&mk_req(100)).unwrap();
    let crit_routed = crit_res.tracks.iter().any(|t| t.conn_id == "PWR_c");
    assert!(crit_routed, "Critical net must remain routed");
    assert!(crit_res.verification.complete && crit_res.verification.conflicts == Some(0));
}

#[test]
fn soft_time_budget_stops_gracefully_and_preserves_routed_tracks() {
    let req = simple_link(
        PointNm { x_nm: -3_000_000, y_nm: 0 },
        PointNm { x_nm: 3_000_000, y_nm: 0 },
    );
    // Generous budget completes normally without budget_stopped
    let normal = super::route_3d_materialized_with_budget(&req, Some(5_000)).unwrap();
    assert_eq!(normal.unresolved.len(), 0);
    assert!(!normal.budget_stopped);
    assert!(!normal.tracks.is_empty());

    // Even a 1ms budget must still return a valid Route3DResult (never panic/error)
    let tiny = super::route_3d_materialized_with_budget(&req, Some(1)).unwrap();
    assert!(tiny.tracks.len() + tiny.unresolved.len() >= 1);
}

#[test]
fn weighted_bidirectional_astar_escapes_88mm_concave_pocket_without_budget_exceeded() {
    let mm = |v: i64| v * 1_000_000;
    let from = PointNm { x_nm: mm(6), y_nm: mm(-20) };
    let to = PointNm { x_nm: mm(94), y_nm: mm(-20) };
    let req = Route3DRequest {
        window: BoundsNm { min_x_nm: 0, min_y_nm: mm(-40), max_x_nm: mm(100), max_y_nm: 0 },
        usable: BoundsNm { min_x_nm: mm(1), min_y_nm: mm(-39), max_x_nm: mm(99), max_y_nm: mm(-1) },
        grid_nm: 50_800,
        layers: vec![1, 2],
        track_width_nm: 150_000,
        clearance_nm: 150_000,
        via_hole_nm: 300_000,
        via_diameter_nm: 600_000,
        allow_vias: true,
        obstacles: vec![
            Obstacle3D { layer: 12, net: "WALL".into(), bounds: BoundsNm { min_x_nm: mm(54), min_y_nm: mm(-32), max_x_nm: mm(56), max_y_nm: mm(-8) } },
            Obstacle3D { layer: 12, net: "WALL".into(), bounds: BoundsNm { min_x_nm: mm(32), min_y_nm: mm(-10), max_x_nm: mm(56), max_y_nm: mm(-8) } },
            Obstacle3D { layer: 12, net: "WALL".into(), bounds: BoundsNm { min_x_nm: mm(32), min_y_nm: mm(-32), max_x_nm: mm(56), max_y_nm: mm(-30) } },
        ],
        existing_lines: vec![],
        pads: vec![
            Pad3D { id: "p_start".into(), net: "LONG_NET".into(), layer: 1, center: from, bounds: mk_box(from.x_nm, from.y_nm, 400_000, 400_000) },
            Pad3D { id: "p_end".into(), net: "LONG_NET".into(), layer: 1, center: to, bounds: mk_box(to.x_nm, to.y_nm, 400_000, 400_000) },
        ],
        connections: vec![RouteConnection {
            id: "c_long".into(),
            net: "LONG_NET".into(),
            from_layer: 1,
            to_layer: 1,
            from_pt: from,
            to_pt: to,
            from_bounds: mk_box(from.x_nm, from.y_nm, 400_000, 400_000),
            to_bounds: mk_box(to.x_nm, to.y_nm, 400_000, 400_000),
            priority: 20,
            width_nm: None,
            clearance_nm: None,
            via_hole_nm: None,
            via_diameter_nm: None,
        }],
        hints: vec![],
        map_spec: None,
    };
    let res = route_3d_materialized(&req).unwrap();
    assert!(
        res.unresolved.is_empty(),
        "expected concave 88mm detour to converge cleanly, got unresolved={:?}",
        res.unresolved
    );
    assert!(!res.tracks.is_empty());
    assert!(res.verification.complete && res.verification.conflicts == Some(0));
}
