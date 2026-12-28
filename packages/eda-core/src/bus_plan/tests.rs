use super::*;
use crate::BoundsNm;

fn lane(id: &str, s: usize, e: usize) -> BusLane {
    BusLane {
        id: id.into(),
        net: id.into(),
        start_rank: s,
        end_rank: e,
        start_layer: 1,
        end_layer: 1,
        is_diff_pair: false,
        start_polarity_cw: true,
        end_polarity_cw: true,
    }
}

#[test]
fn paper_fig2_four_line_example_3_1_4_2_exact_inversions_precedence_and_via_bound() {
    // 2610.35601v1 Fig. 2 & 3 (1-indexed destination arrival order: 3, 1, 4, 2):
    // Mapping 0-indexed start_rank -> end_rank:
    // lane 0 (1-idx 1) arrives at end_rank 1 (pos 2)
    // lane 1 (1-idx 2) arrives at end_rank 3 (pos 4)
    // lane 2 (1-idx 3) arrives at end_rank 0 (pos 1)
    // lane 3 (1-idx 4) arrives at end_rank 2 (pos 3)
    // Check: arrival sequence at end_rank 0,1,2,3 is lanes (3, 1, 4, 2)!
    // Inversions (i < j, end[i] > end[j]): (0,2)={1,3}, (1,2)={2,3}, (1,3)={2,4}.
    // Mandatory precedence for triple (0,1,2): (0,1) not inv, (0,2) inv, (1,2) inv -> t_{1,2} < t_{0,2} (1-idx: t23 < t13)!
    let lanes = vec![
        lane("L1", 0, 1),
        lane("L2", 1, 3),
        lane("L3", 2, 0),
        lane("L4", 3, 2),
    ];
    let diag = diagnose_bus_window(&lanes, &[1, 2]).unwrap();
    assert_eq!(diag.inversions.len(), 3);
    assert!(diag.inversions.contains(&InversionPair { i: 0, j: 2 }));
    assert!(diag.inversions.contains(&InversionPair { i: 1, j: 2 }));
    assert!(diag.inversions.contains(&InversionPair { i: 1, j: 3 }));
    assert!(
        diag.mandatory_precedences.contains(&CrossingPrecedence {
            earlier: InversionPair { i: 1, j: 2 }, // 1-idx {2,3}
            later: InversionPair { i: 0, j: 2 },   // 1-idx {1,3}
        }),
        "Fig. 2 MUST enforce t23 < t13, got {:?}",
        diag.mandatory_precedences
    );
    assert_eq!(diag.lis_length, 2);
    assert_eq!(diag.two_layer_same_side_via_lower_bound, Some(4));
}

#[test]
fn monotone_and_fully_reversed_buses_match_lemma1_bounds() {
    let mono = vec![lane("A", 0, 0), lane("B", 1, 1), lane("C", 2, 2), lane("D", 3, 3)];
    let d_mono = diagnose_bus_window(&mono, &[1, 2]).unwrap();
    assert_eq!(d_mono.inversions.len(), 0);
    assert_eq!(d_mono.lis_length, 4);
    assert_eq!(d_mono.two_layer_same_side_via_lower_bound, Some(0));

    let rev = vec![lane("A", 0, 3), lane("B", 1, 2), lane("C", 2, 1), lane("D", 3, 0)];
    let d_rev = diagnose_bus_window(&rev, &[1, 2]).unwrap();
    assert_eq!(d_rev.inversions.len(), 6);
    assert_eq!(d_rev.lis_length, 1);
    assert_eq!(d_rev.two_layer_same_side_via_lower_bound, Some(6));
}

#[test]
fn differential_chirality_inversion_flags_polarity_swap_required() {
    let mut l0 = lane("DIFF0", 0, 0);
    l0.is_diff_pair = true;
    l0.start_polarity_cw = true;
    l0.end_polarity_cw = false;
    let l1 = lane("SE1", 1, 1);
    let diag = diagnose_bus_window(&[l0, l1], &[1, 2]).unwrap();
    assert_eq!(diag.polarity_swap_required, vec!["DIFF0".to_string()]);
}

#[test]
fn rejects_invalid_or_duplicate_bus_permutations() {
    let dup = vec![lane("A", 0, 0), lane("A", 1, 1)];
    assert!(matches!(diagnose_bus_window(&dup, &[1, 2]), Err(BusReject::DuplicateLaneId(_))));

    let bad_perm = vec![lane("A", 0, 1), lane("B", 1, 1)];
    assert!(matches!(diagnose_bus_window(&bad_perm, &[1, 2]), Err(BusReject::InvalidPermutation(_))));
}

#[test]
fn full_inversion_triple_emits_middle_betweenness_disjunction() {
    // Wave-4 Stream 5 counterexample: [3, 2, 1] (zero-indexed [2, 1, 0]) has 3 inversions,
    // 0 fixed linear precedences, and 1 mandatory middle-betweenness disjunction:
    // t(0,2) MUST lie strictly between t(0,1) and t(1,2).
    let rev3 = vec![lane("L0", 0, 2), lane("L1", 1, 1), lane("L2", 2, 0)];
    let d = diagnose_bus_window(&rev3, &[1, 2]).unwrap();
    assert_eq!(d.inversions.len(), 3);
    assert!(d.mandatory_precedences.is_empty());
    assert_eq!(
        d.disjunctive_triples,
        vec![MiddleCrossingDisjunction {
            middle: InversionPair { i: 0, j: 2 },
            outer_a: InversionPair { i: 0, j: 1 },
            outer_b: InversionPair { i: 1, j: 2 },
        }]
    );
}

#[allow(clippy::too_many_arguments)]
fn plan_lane(
    id: &str,
    start_rank: usize,
    end_rank: usize,
    start_layer: i32,
    end_layer: i32,
    is_diff_pair: bool,
    start_cw: bool,
    end_cw: bool,
) -> BusPlanLane {
    BusPlanLane {
        base: BusLane {
            id: id.into(),
            net: id.into(),
            start_rank,
            end_rank,
            start_layer,
            end_layer,
            is_diff_pair,
            start_polarity_cw: start_cw,
            end_polarity_cw: end_cw,
        },
        allowed_layer_mask: 0,
    }
}

fn haas_default_request(
    lanes: Vec<BusPlanLane>,
    available_layers: Vec<i32>,
    u_max_nm: i64,
    via_keepout: Vec<BoundsNm>,
) -> BusPlanRequest {
    BusPlanRequest {
        lanes,
        available_layers,
        frame: BusFrameSpec::haas_default(u_max_nm),
        crossing_windows: vec![],
        fixed_keepouts: vec![],
        transition: LayerTransitionRule {
            max_changes_per_lane: 3,
            global_allowed_layer_mask: 0,
            via_keepout,
        },
        max_crossing_states: 10_000,
        max_layer_states: 50_000,
        max_backbone_candidates: 16,
    }
}

#[test]
fn golden_1_haas_fig2_exact_plan_vias_and_clearance() {
    // Berth arrival order [3,1,4,2] => start_rank -> end_rank permutation = [1, 3, 0, 2]
    let lanes = vec![
        plan_lane("L1", 0, 1, 1, 1, false, true, true),
        plan_lane("L2", 1, 3, 1, 1, false, true, true),
        plan_lane("L3", 2, 0, 1, 1, false, true, true),
        plan_lane("L4", 3, 2, 1, 1, false, true, true),
    ];
    let req = haas_default_request(lanes, vec![1, 2], 4_032_000, vec![]);
    let plan = plan_bus_layers_and_vias(&req).expect("Haas Fig.2 MUST solve cleanly on 2L");

    assert_eq!(plan.permutation, vec![1, 3, 0, 2]);
    assert_eq!(plan.objective.lower_bound_vias, 4);
    assert_eq!(plan.objective.layer_changes, 4);
    assert_eq!(plan.objective.physical_barrels, 4);
    assert!(plan.optimality_proved);

    let u12 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 1, j: 2 }).unwrap().u_nm;
    let u02 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 2 }).unwrap().u_nm;
    assert!(u12 < u02, "Haas Fig.2 MUST satisfy t23 < t13 (u12={u12}, u02={u02})");
    for c in &plan.crossings {
        assert_ne!(c.layer_i, c.layer_j, "crossing lanes MUST occupy distinct layers");
    }
    // Pairwise Euclidean via-center distance >= v_v (380_000 nm)
    for a in 0..plan.vias.len() {
        for b in (a + 1)..plan.vias.len() {
            let dx = i128::from(plan.vias[a].x_nm) - i128::from(plan.vias[b].x_nm);
            let dy = i128::from(plan.vias[a].y_nm) - i128::from(plan.vias[b].y_nm);
            assert!(dx * dx + dy * dy >= 380_000i128 * 380_000i128);
        }
    }
}

#[test]
fn golden_2_full_inversion_triple_rejects_illegal_prefix_and_flips_yang_baxter_branch() {
    // Part A: Illegal prefix {(0,2)} violates Papi convex-order closure -> MUST reject!
    assert!(!is_valid_inversion_prefix(&[InversionPair { i: 0, j: 2 }], &[2, 1, 0]));
    assert!(is_valid_inversion_prefix(&[InversionPair { i: 1, j: 2 }], &[2, 1, 0]));

    // Part B: Crossing windows block Branch A (t01 < t02 < t12), forcing Branch B (t12 < t02 < t01)
    let lanes = vec![
        plan_lane("L0", 0, 2, 1, 1, false, true, true),
        plan_lane("L1", 1, 1, 1, 1, false, true, true),
        plan_lane("L2", 2, 0, 1, 1, false, true, true),
    ];
    let mut req = haas_default_request(lanes, vec![1, 2], 4_032_000, vec![]);
    req.crossing_windows = vec![
        CrossingWindowNm { i: 1, j: 2, u_lo_nm: 907_200, u_hi_nm: 1_512_000 },
        CrossingWindowNm { i: 0, j: 2, u_lo_nm: 1_512_000, u_hi_nm: 2_217_600 },
        CrossingWindowNm { i: 0, j: 1, u_lo_nm: 2_217_600, u_hi_nm: 2_822_400 },
    ];
    let plan = plan_bus_layers_and_vias(&req).expect("Branch B MUST solve cleanly in 4 vias");

    let u12 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 1, j: 2 }).unwrap().u_nm;
    let u02 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 2 }).unwrap().u_nm;
    let u01 = plan.crossings.iter().find(|c| c.pair == InversionPair { i: 0, j: 1 }).unwrap().u_nm;
    assert!(u12 < u02 && u02 < u01, "MUST choose Yang-Baxter Branch B: t12 < t02 < t01");
    assert_eq!(plan.objective.layer_changes, 4);
    assert_eq!(plan.objective.lower_bound_vias, 4);
    assert!(plan.optimality_proved);
}

#[test]
fn golden_3_diff_pair_polarity_swap_reuses_crossing_dive_and_counts_four_barrels() {
    let lanes = vec![
        plan_lane("DP0", 0, 1, 1, 1, true, true, false), // polarity flip!
        plan_lane("SE1", 1, 0, 1, 1, false, true, true),
    ];
    let req = haas_default_request(lanes.clone(), vec![1, 2], 4_032_000, vec![]);
    let plan = plan_bus_layers_and_vias(&req).expect("DP0+SE1 MUST solve with 2 logical dives / 4 barrels");

    // SE1 MUST be backbone so DP0 reuses its mandatory polarity-swap dive to cross SE1!
    assert_eq!(plan.planar_backbone, vec![1]);
    assert_eq!(plan.objective.layer_changes, 2);
    assert_eq!(plan.objective.physical_barrels, 4);
    assert_eq!(plan.vias.len(), 2);
    assert!(
        plan.vias[0].pair_barrel_offset_nm >= 380_000,
        "crossover same-side barrels MUST stagger >= v_v, got {}",
        plan.vias[0].pair_barrel_offset_nm
    );
    assert!(plan.optimality_proved);

    // Negative sub-test: narrow trunk lacks pair via room (D_v + p_pair = 902_000 nm) -> fail-closed NoViaRoom
    let tight_req = haas_default_request(lanes, vec![1, 2], 1_800_000, vec![]);
    assert!(matches!(
        plan_bus_layers_and_vias(&tight_req),
        Err(BusPlanError::NoViaRoom { lane: 0, .. })
    ));
}

#[test]
fn golden_4_k4_central_via_keepout_infeasible_on_2l_and_3l_solves_clean_on_4l() {
    let lanes = vec![
        plan_lane("L0", 0, 3, 1, 1, false, true, true),
        plan_lane("L1", 1, 2, 1, 1, false, true, true),
        plan_lane("L2", 2, 1, 1, 1, false, true, true),
        plan_lane("L3", 3, 0, 1, 1, false, true, true),
    ];
    let mid_keepout = vec![BoundsNm {
        min_x_nm: 1_159_200,
        min_y_nm: -500_000,
        max_x_nm: 2_520_000,
        max_y_nm: 1_500_000,
    }];
    let mk = |layers: Vec<i32>| {
        let mut req = haas_default_request(lanes.clone(), layers, 3_830_400, mid_keepout.clone());
        // Force all 6 K4 crossings inside the via-free central neck
        req.crossing_windows = (0..4)
            .flat_map(|i| {
                ((i + 1)..4).map(move |j| CrossingWindowNm {
                    i,
                    j,
                    u_lo_nm: 1_209_600,
                    u_hi_nm: 2_469_600,
                })
            })
            .collect();
        req
    };

    // 2L and 3L MUST prove infeasible across all 16 reduced words (chi(K4) = 4)!
    assert_eq!(plan_bus_layers_and_vias(&mk(vec![1, 2])).unwrap_err(), BusPlanError::NoLayerAssignment);
    assert_eq!(plan_bus_layers_and_vias(&mk(vec![1, 2, 3])).unwrap_err(), BusPlanError::NoLayerAssignment);

    // 4L MUST solve at exact Lemma 1 floor = 6 vias with ZERO vias inside [1_159_200, 2_520_000]!
    let plan4 = plan_bus_layers_and_vias(&mk(vec![1, 2, 3, 4])).expect("4L MUST planarize K4 cleanly");
    assert_eq!(plan4.objective.layer_changes, 6);
    assert_eq!(plan4.objective.physical_barrels, 6);
    assert!(plan4.vias.iter().all(|v| v.u_nm < 1_159_200 || v.u_nm > 2_520_000));
    assert!(plan4.optimality_proved);
    for a in 0..plan4.vias.len() {
        for b in (a + 1)..plan4.vias.len() {
            let dx = i128::from(plan4.vias[a].x_nm) - i128::from(plan4.vias[b].x_nm);
            let dy = i128::from(plan4.vias[a].y_nm) - i128::from(plan4.vias[b].y_nm);
            assert!(dx * dx + dy * dy >= 380_000i128 * 380_000i128);
        }
    }
}
