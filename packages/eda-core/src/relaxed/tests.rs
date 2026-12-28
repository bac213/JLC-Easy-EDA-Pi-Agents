use super::geom::{
    build_chain_meta, build_pair_indices, clear_box, contains_box, is_perpendicular_axis,
    move_box, move_point, target_side,
};
use super::seed::seed_structured_rows;
use super::*;
use crate::{segment_intersects_box, BoundsNm, PointNm};

#[test]
fn short_rc_and_two_cap_banks_do_not_block_their_own_hops() {
    let rect = |x: i64, y: i64| BoundsNm { min_x_nm: -x, max_x_nm: x, min_y_nm: -y, max_y_nm: y };
    let part = |id: &str, net: &str, y_nm, w, h, pitch| {
        let is_cap = id.starts_with('C');
        RelaxedPart {
            id: id.into(),
            net: net.into(),
            bounds: rect(w, h),
            cx_nm: 0,
            cy_nm: 0,
            pin: PointNm { x_nm: pitch, y_nm: 0 },
            other_pin: Some(PointNm { x_nm: -pitch, y_nm: 0 }),
            target: PointNm { x_nm: 3_430_000, y_nm },
            can_turn: !is_cap,
            can_turn_180: is_cap,
            is_cap,
            priority: if id == "C96" || id == "C95" { 30 } else { -10 },
        }
    };
    let req = RelaxedRequest {
        usable: rect(20_000_000, 20_000_000),
        anchor: rect(4_780_000, 3_100_000),
        parts: vec![
            part("R29", "MCLK", -1_050_000, 1_461_000, 737_000, 753_000),
            part("C95", "A", 450_000, 1_517_000, 837_000, 700_000),
            part("C94", "A", 450_000, 2_040_000, 980_000, 1_000_000),
            part("C96", "B", 950_000, 1_517_000, 837_000, 700_000),
            part("R34", "B", 950_000, 1_461_000, 737_000, 753_000),
        ],
        chains: vec![vec!["C95".into(), "C94".into()], vec!["C96".into(), "R34".into()]],
        pairs: vec![],
        obstacles: vec![],
        exit_pins: vec![],
        grid_nm: 50_800,
        gap_nm: 300_000,
        comfort_gap_nm: 500_000,
        corridor_buffer_nm: 300_000,
        max_reach_nm: 8_000_000,
        iterations: 1000,
    };
    let result = solve_relaxed(&req).unwrap();
    assert_eq!(result.moves.len(), req.parts.len());
    let pads = |id: &str| {
        let p = req.parts.iter().find(|p| p.id == id).unwrap();
        let m = result.moves.iter().find(|m| m.id == id).unwrap();
        let moved = |q| move_point(q, 0, 0, m.dx_nm, m.dy_nm, m.turn);
        (moved(p.pin), moved(p.other_pin.unwrap()))
    };
    for (head, tail) in [("C95", "C94"), ("C96", "R34")] {
        let (p, g) = pads(head);
        let (q, r) = pads(tail);
        let mut exclusion = rect(650_000, 650_000);
        exclusion = move_box(exclusion, 0, 0, g.x_nm, g.y_nm, 0);
        assert!(!segment_intersects_box(p, q, exclusion), "{head}: {p:?} -> {q:?} near {g:?}");
        assert!(q.x_nm - p.x_nm > (q.y_nm - p.y_nm).abs(), "{head} {p:?} {q:?}");
        assert_eq!(p.x_nm, g.x_nm);
        assert!((p.y_nm - q.y_nm).abs() <= req.grid_nm, "{head} {p:?} {q:?}");
        if tail == "C94" {
            assert_eq!((g.y_nm - p.y_nm).signum(), (r.y_nm - q.y_nm).signum());
        }
    }
}

#[test]
fn relaxed_solver_places_20_parts_fast_with_zero_collisions_and_neat_rows() {
    let usable = BoundsNm {
        min_x_nm: -20_000_000,
        min_y_nm: -20_000_000,
        max_x_nm: 20_000_000,
        max_y_nm: 20_000_000,
    };
    let anchor = BoundsNm {
        min_x_nm: -4_000_000,
        min_y_nm: -4_000_000,
        max_x_nm: 4_000_000,
        max_y_nm: 4_000_000,
    };
    let mut parts = Vec::new();
    for k in 0..20 {
        let side = k % 4;
        let offset = ((k / 4) as i64 - 2) * 1_200_000;
        let target = match side {
            0 => PointNm { x_nm: -4_000_000, y_nm: offset },
            1 => PointNm { x_nm: 4_000_000, y_nm: offset },
            2 => PointNm { x_nm: offset, y_nm: -4_000_000 },
            _ => PointNm { x_nm: offset, y_nm: 4_000_000 },
        };
        let cx = 12_000_000 + (k as i64) * 2_000_000;
        let cy = 12_000_000;
        let is_cap = k % 2 == 0;
        // All parts start horizontally (0 deg); Bottom/Top caps with can_turn_180 MUST rotate 90 deg vertical!
        parts.push(RelaxedPart {
            id: format!("P{k}"),
            net: format!("NET_{k}"),
            bounds: BoundsNm {
                min_x_nm: cx - 700_000,
                min_y_nm: cy - 400_000,
                max_x_nm: cx + 700_000,
                max_y_nm: cy + 400_000,
            },
            cx_nm: cx,
            cy_nm: cy,
            pin: PointNm { x_nm: cx - 450_000, y_nm: cy },
            other_pin: Some(PointNm { x_nm: cx + 450_000, y_nm: cy }),
            target,
            can_turn: !is_cap,
            can_turn_180: is_cap,
            is_cap,
            priority: if is_cap { 20 } else { 10 },
        });
    }
    let req = RelaxedRequest {
        usable,
        anchor,
        obstacles: Vec::new(),
        exit_pins: vec![ExitPin {
            x_nm: 4_000_000,
            y_nm: 600_000,
            side: Side::Right,
        }],
        parts,
        pairs: vec![("P2".to_string(), "P6".to_string())],
        chains: Vec::new(),
        gap_nm: 300_000,
        comfort_gap_nm: 550_000,
        corridor_buffer_nm: 500_000,
        grid_nm: 50_800,
        max_reach_nm: 8_000_000,
        iterations: 2000,
    };

    let res = solve_relaxed(&req).expect("solve_relaxed ok");
    assert_eq!(res.moves.len(), 20, "all 20 parts placed");
    assert_eq!(res.crossings, 0, "zero flyline crossings");

    // Verify zero collisions, perpendicular orientation on every side (including MLCC caps!),
    // and razor-sharp inner-edge flush alignment on Top & Bottom rows!
    let mut boxes = Vec::new();
    let mut bottom_top_edges = Vec::new();
    for m in &res.moves {
        let p = req.parts.iter().find(|p| p.id == m.id).unwrap();
        let b = move_box(p.bounds, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn);
        let s = target_side(p.target, anchor);
        assert!(
            is_perpendicular_axis(p, m.turn, s),
            "part {} on {:?} must stand perpendicular (turn={})",
            p.id,
            s,
            m.turn
        );
        assert!(contains_box(usable, b));
        assert!(clear_box(anchor, b, req.gap_nm));
        for &other in &boxes {
            assert!(clear_box(other, b, req.gap_nm), "zero collisions");
        }
        if s == Side::Bottom {
            bottom_top_edges.push(b.max_y_nm);
        }
        boxes.push(b);
    }
    let min_e = *bottom_top_edges.iter().min().unwrap();
    let max_e = *bottom_top_edges.iter().max().unwrap();
    assert!(
        max_e - min_e <= req.grid_nm,
        "all bottom Ring-0 parts must share a razor-sharp flush top edge: diff={} nm",
        max_e - min_e
    );
}

#[test]
fn relaxed_solver_builds_inline_rc_wings_and_flanked_1r1c_without_inversion() {
    let usable = BoundsNm {
        min_x_nm: -25_000_000,
        min_y_nm: -25_000_000,
        max_x_nm: 25_000_000,
        max_y_nm: 25_000_000,
    };
    let anchor = BoundsNm {
        min_x_nm: -4_000_000,
        min_y_nm: -4_000_000,
        max_x_nm: 4_000_000,
        max_y_nm: 4_000_000,
    };
    let mk = |id: &str, net: &str, cx: i64, hw: i64, hh: i64, target: PointNm, is_cap: bool, priority: i32| RelaxedPart {
        id: id.to_string(),
        net: net.to_string(),
        bounds: BoundsNm {
            min_x_nm: cx - hw,
            min_y_nm: 14_000_000 - hh,
            max_x_nm: cx + hw,
            max_y_nm: 14_000_000 + hh,
        },
        cx_nm: cx,
        cy_nm: 14_000_000,
        pin: PointNm { x_nm: cx - (hw * 6 / 10), y_nm: 14_000_000 },
        other_pin: Some(PointNm { x_nm: cx + (hw * 6 / 10), y_nm: 14_000_000 }),
        target,
        can_turn: true,
        can_turn_180: is_cap,
        is_cap,
        priority,
    };

    // Locked center-bottom differential pair obstacle (simulates R22/R21 + bridge + exit corridor)
    let center_pair_obs = BoundsNm {
        min_x_nm: -1_400_000,
        min_y_nm: -12_000_000,
        max_x_nm: 1_400_000,
        max_y_nm: -4_300_000,
    };

    let parts = vec![
        // Top 1R+1C filters: R32+C89 (left of mid) & R33+C90 (right of mid)
        mk("C89", "$T1", -18_000_000, 600_000, 350_000, PointNm { x_nm: -1_000_000, y_nm: 4_000_000 }, true, 30),
        mk("R32", "$T1", -15_000_000, 800_000, 450_000, PointNm { x_nm: -1_000_000, y_nm: 4_000_000 }, false, -25),
        mk("C90", "$T2", -12_000_000, 600_000, 350_000, PointNm { x_nm: 500_000, y_nm: 4_000_000 }, true, 30),
        mk("R33", "$T2", -9_000_000, 800_000, 450_000, PointNm { x_nm: 500_000, y_nm: 4_000_000 }, false, -25),
        // Bottom-left 4-part RC wing: C85 -> C83 -> C84 -> R30
        mk("C85", "$2N45", -6_000_000, 700_000, 400_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, 30),
        mk("C83", "$2N45", -2_000_000, 1_500_000, 900_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, -10),
        mk("C84", "$2N45", 2_000_000, 1_500_000, 900_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, true, -10),
        mk("R30", "$2N45", 6_000_000, 800_000, 450_000, PointNm { x_nm: -2_200_000, y_nm: -4_000_000 }, false, -25),
        // Bottom-right 4-part RC wing: C88 -> C86 -> C87 -> R31
        mk("C88", "$2N44", 9_000_000, 700_000, 400_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, 30),
        mk("C86", "$2N44", 12_000_000, 1_200_000, 750_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, -10),
        mk("C87", "$2N44", 15_500_000, 1_200_000, 750_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, true, -10),
        mk("R31", "$2N44", 19_000_000, 800_000, 450_000, PointNm { x_nm: 2_200_000, y_nm: -4_000_000 }, false, -25),
    ];

    let req = RelaxedRequest {
        usable,
        anchor,
        obstacles: vec![center_pair_obs],
        exit_pins: Vec::new(),
        parts,
        pairs: Vec::new(),
        chains: vec![
            vec!["C89".into(), "R32".into()],
            vec!["C90".into(), "R33".into()],
            vec!["C85".into(), "C83".into(), "C84".into(), "R30".into()],
            vec!["C88".into(), "C86".into(), "C87".into(), "R31".into()],
        ],
        gap_nm: 300_000,
        comfort_gap_nm: 500_000,
        corridor_buffer_nm: 500_000,
        grid_nm: 50_800,
        max_reach_nm: 8_000_000,
        iterations: 1600,
    };

    let res = solve_relaxed(&req).expect("solve_relaxed ok");
    assert_eq!(res.moves.len(), 12, "all 12 parts including C84 and R30 must be placed!");

    let pin_of = |id: &str| -> PointNm {
        let p = req.parts.iter().find(|p| p.id == id).unwrap();
        let m = res.moves.iter().find(|m| m.id == id).unwrap();
        move_point(p.pin, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn)
    };
    let box_of = |id: &str| -> BoundsNm {
        let p = req.parts.iter().find(|p| p.id == id).unwrap();
        let m = res.moves.iter().find(|m| m.id == id).unwrap();
        move_box(p.bounds, p.cx_nm, p.cy_nm, m.dx_nm, m.dy_nm, m.turn)
    };

    // 1. Zero collision with center differential pair obstacle
    for id in ["C85", "C83", "C84", "R30", "C88", "C86", "C87", "R31"] {
        assert!(clear_box(box_of(id), center_pair_obs, req.gap_nm), "{id} must stay clear of center pair corridor");
    }

    // 2. Top 1R+1C: C89 closer to IC than R32, C90 closer than R33 (zero inversion!)
    let d_c89 = ((pin_of("C89").x_nm + 1_000_000) as f64).hypot((pin_of("C89").y_nm - 4_000_000) as f64);
    let d_r32 = ((pin_of("R32").x_nm + 1_000_000) as f64).hypot((pin_of("R32").y_nm - 4_000_000) as f64);
    assert!(d_c89 < d_r32, "C89 ({d_c89}) must sit closer to IC than R32 ({d_r32})");
    let d_c90 = ((pin_of("C90").x_nm - 500_000) as f64).hypot((pin_of("C90").y_nm - 4_000_000) as f64);
    let d_r33 = ((pin_of("R33").x_nm - 500_000) as f64).hypot((pin_of("R33").y_nm - 4_000_000) as f64);
    assert!(d_c90 < d_r33, "C90 ({d_c90}) must sit closer to IC than R33 ({d_r33})");

    // 3. Bottom-left inline wing: strictly monotone outward LEFT (`R30 < C84 < C83 < C85`) with bus-aligned signal pads!
    let (p_c85, p_c83, p_c84, p_r30) = (pin_of("C85"), pin_of("C83"), pin_of("C84"), pin_of("R30"));
    assert!(
        p_r30.x_nm < p_c84.x_nm && p_c84.x_nm < p_c83.x_nm && p_c83.x_nm < p_c85.x_nm,
        "left wing must flow strictly inline R30 < C84 < C83 < C85, got {:?}",
        (p_r30.x_nm, p_c84.x_nm, p_c83.x_nm, p_c85.x_nm)
    );
    assert!(
        (p_r30.y_nm - p_c85.y_nm).abs() <= 400_000 && (p_c84.y_nm - p_c85.y_nm).abs() <= 400_000,
        "left wing signal pads must align on a clean horizontal bus: y={:?}",
        (p_r30.y_nm, p_c84.y_nm, p_c83.y_nm, p_c85.y_nm)
    );

    // 4. Bottom-right inline wing: strictly monotone outward RIGHT (`C88 < C86 < C87 < R31`)!
    let (p_c88, p_c86, p_c87, p_r31) = (pin_of("C88"), pin_of("C86"), pin_of("C87"), pin_of("R31"));
    assert!(
        p_c88.x_nm < p_c86.x_nm && p_c86.x_nm < p_c87.x_nm && p_c87.x_nm < p_r31.x_nm,
        "right wing must flow strictly inline C88 < C86 < C87 < R31, got {:?}",
        (p_c88.x_nm, p_c86.x_nm, p_c87.x_nm, p_r31.x_nm)
    );

    // Both supply pins can lie to the left of the IC midpoint, with
    // the reserved differential bridge between them (CODER.3 / .6).
    let mut offset = req;
    offset.obstacles[0].min_x_nm = -2_517_000;
    offset.obstacles[0].max_x_nm = 517_000;
    for p in &mut offset.parts {
        if p.target.y_nm < 0 {
            p.target.x_nm = if p.target.x_nm < 0 { -1_750_000 } else { -250_000 };
        }
    }
    let (chains, membership) = build_chain_meta(&offset);
    let (_, partners) = build_pair_indices(&offset);
    let seeded = seed_structured_rows(&offset, &partners, &chains, &membership);
    for (chain, direction) in chains[2..].iter().zip([-1, 1]) {
        assert_eq!(chain.wing_dir, direction);
        for pair in chain.members.windows(2) {
            let (a, b) = (seeded[pair[0]], seeded[pair[1]]);
            assert!(a.placed && b.placed);
            assert!((b.pin.x_nm - a.pin.x_nm) * direction > 0);
            assert!((b.pin.y_nm - a.pin.y_nm).abs() <= 400_000);
        }
    }
}
