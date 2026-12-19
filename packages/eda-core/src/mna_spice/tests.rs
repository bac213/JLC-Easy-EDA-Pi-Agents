//! Comprehensive golden regression suite for `mna_spice`:
//! - Codex A: Topology & Index-2 prechecks (all 6+ fatal error codes + 4 controlled-source counterexamples)
//! - Codex A + MNA-1: Pow2-Ruiz + `Dot2`-IR ill-conditioned `1uOhm..1TOhm` + `N=256` dual-tier solver consistency
//! - Codex B1 + B2: TR-BDF2 single-LU `(factor, solve)==(1,3)`, singular C, lossless LC 100-cycle, stiff damping slope ~1.0
//! - MNA-2: 8-channel SDR BPF (all 8 channels), Tian Fig.9 + probe flip, SLYT701 masking >2.5x,
//!   SLAA571A 2-stage 16-bit settling 2568.41 us, 10uF||100nF PDN anti-resonance 270.827 mOhm @ 12.945 MHz,
//!   and strong mutual coupling k=0.99 (<1e-12).

use std::time::Instant;

use super::*;
use crate::mna_spice::rf_analog::logspace_hz;

fn v_dc(id: &str, p: usize, n: usize, dc: f64) -> Element {
    Element::VoltageSource {
        id: id.to_string(),
        n_pos: NodeId(p),
        n_neg: NodeId(n),
        dc,
        ac: Complex64::ZERO,
        tran: Waveform::Dc(dc),
    }
}

fn i_dc(id: &str, p: usize, n: usize, dc: f64) -> Element {
    Element::CurrentSource {
        id: id.to_string(),
        n_pos: NodeId(p),
        n_neg: NodeId(n),
        dc,
        ac: Complex64::ZERO,
        tran: Waveform::Dc(dc),
    }
}

fn r_el(id: &str, p: usize, n: usize, ohm: f64) -> Element {
    Element::Resistor {
        id: id.to_string(),
        n_pos: NodeId(p),
        n_neg: NodeId(n),
        resistance_ohm: ohm,
    }
}

#[test]
fn codex_a_no_ground_and_float_island() {
    // 1a) No branch incident to ground NodeId(0)
    let no_gnd = vec![r_el("R12", 1, 2, 1e3)];
    let err = compile_circuit(&no_gnd, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::NoGround);

    // 1b) Grounded branch plus isolated floating island {1, 2}
    let float_net = vec![r_el("R30", 3, 0, 1e3), r_el("R12", 1, 2, 1e3)];
    let err = compile_circuit(&float_net, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::FloatIsland);
    match err {
        MnaError::Topology { primary, .. } => {
            assert!(primary.nodes.contains(&NodeId(1)));
            assert!(primary.nodes.contains(&NodeId(2)));
            assert!(primary.branches.iter().any(|b| b == "R12"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

#[test]
fn codex_a_voltage_loop_vcvs_and_cv_loop() {
    let base = vec![
        v_dc("Vs12", 1, 2, 5.0),
        v_dc("Vs20", 2, 0, 3.0),
        Element::Vcvs {
            id: "VCVS01".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(1),
            ctrl_pos: NodeId(2),
            ctrl_neg: NodeId(0),
            gain: 2.0,
        },
    ];
    let err = compile_circuit(&base, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::VoltageLoop);
    assert!(err.witness_branches().iter().any(|b| b == "VCVS01"));

    // Adding C01 also forms a controlled-voltage C-V loop.
    let mut with_cap = base;
    with_cap.push(Element::simple_cap("C01", NodeId(0), NodeId(1), 1e-9));
    let expanded = expand_elements(&with_cap).unwrap();
    let rep = check_topology(
        &expanded,
        AnalysisKind::Dc,
        GminPolicy::StrictError,
        TopologyCheckMode::BoardLinear,
    );
    assert!(rep.errors.iter().any(|e| e.code == MnaErrorCode::VoltageLoop));
    assert!(rep
        .errors
        .iter()
        .any(|e| e.code == MnaErrorCode::CtrlVCvLoop && e.branches.iter().any(|b| b == "VCVS01")));
}

#[test]
fn codex_a_inductor_voltage_dc_short_and_dcr_fix() {
    let short_net = vec![
        Element::simple_ind("L12", NodeId(1), NodeId(2), 10e-6),
        Element::simple_ind("L20", NodeId(2), NodeId(0), 10e-6),
        v_dc("Vs01", 0, 1, 5.0),
    ];
    let err = compile_circuit(&short_net, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::InductorVoltageDcLoop);
    match err {
        MnaError::Topology { primary, .. } => {
            assert!(
                primary.detail.contains("inconsistent_source_sum"),
                "detail={}",
                primary.detail
            );
            assert!(primary.branches.iter().any(|b| b == "Vs01"));
            assert!(primary.branches.iter().any(|b| b == "L12"));
        }
        other => panic!("unexpected {other:?}"),
    }

    // Adding finite DCR resolves the DC short cleanly.
    let fixed_net = vec![
        Element::Inductor {
            id: "L12".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(2),
            inductance_h: 10e-6,
            dcr_ohm: 1e-3,
            c_par_f: 0.0,
            q_factor: 0.0,
            i_init: None,
        },
        Element::simple_ind("L20", NodeId(2), NodeId(0), 10e-6),
        v_dc("Vs01", 0, 1, 5.0),
    ];
    let mna = compile_circuit(&fixed_net, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let dc = solve_dc(&mna, &LinearSolverConfig::default()).unwrap();
    assert!((dc.node_voltage(NodeId(1)) + 5.0).abs() < 1e-12);
}

#[test]
fn codex_a_pure_c_capacitor_cutset_and_gmin_policy() {
    // Partition {1, 2} separated from {0, 3} strictly by C13 and C20.
    let net = vec![
        v_dc("Vs30", 3, 0, 10.0),
        r_el("R12", 1, 2, 1e3),
        Element::simple_cap("C13", NodeId(1), NodeId(3), 1e-6),
        Element::simple_cap("C20", NodeId(2), NodeId(0), 1e-6),
    ];
    let err = compile_circuit(&net, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::CapacitorCutset);
    let wb = err.witness_branches();
    assert_eq!(wb.len(), 2);
    assert!(wb.iter().any(|b| b == "C13") && wb.iter().any(|b| b == "C20"));

    // Explicit opt-in DcIslandShunt succeeds and records disclosure warning.
    let mna_gmin =
        compile_circuit(&net, AnalysisKind::Dc, GminPolicy::DcIslandShunt(1e-12)).unwrap();
    assert!(mna_gmin
        .warnings
        .iter()
        .any(|w| matches!(w, TopologyWarning::DcGminShuntApplied { .. })));
    let dc = solve_dc(&mna_gmin, &LinearSolverConfig::default()).unwrap();
    assert!(dc.node_voltage(NodeId(1)).is_finite());

    // AC sweep works without Gmin: 1uF-1uF divider at 1 kHz gives exact ~0.5x transfer.
    let cap_div = vec![
        Element::VoltageSource {
            id: "V1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ONE,
            tran: Waveform::Dc(0.0),
        },
        Element::simple_cap("C1", NodeId(1), NodeId(2), 1e-6),
        Element::simple_cap("C2", NodeId(2), NodeId(0), 1e-6),
    ];
    let mna_ac = compile_circuit(&cap_div, AnalysisKind::Ac, GminPolicy::StrictError).unwrap();
    let ac = solve_ac_sweep(&mna_ac, &[1e3], &LinearSolverConfig::default()).unwrap();
    let v2 = ac.points[0].node_voltage(NodeId(2));
    assert!((v2.re - 0.5).abs() < 1e-14 && v2.im.abs() < 1e-14);
}

#[test]
fn codex_a_pure_i_and_li_cutset_and_controlled_counterexamples() {
    // Variant A: pure current-source cutset around node 1
    let pure_i = vec![
        r_el("R20", 2, 0, 100.0),
        r_el("R30", 3, 0, 100.0),
        i_dc("Is10", 1, 0, 1e-3),
        i_dc("Is12", 1, 2, 1e-3),
        i_dc("Is13", 1, 3, 1e-3),
    ];
    let err_a = compile_circuit(&pure_i, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_a.code(), MnaErrorCode::CurrentCutset);
    assert_eq!(err_a.witness_branches().len(), 3);

    // 3.1 Four-node VCVS C-V loop
    let vcvs_cv = vec![
        Element::simple_cap("C12", NodeId(1), NodeId(2), 1e-6),
        Element::simple_cap("C20", NodeId(2), NodeId(0), 1e-6),
        r_el("R30", 3, 0, 1e3),
        Element::Vcvs {
            id: "E10".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(3),
            ctrl_neg: NodeId(0),
            gain: 2.0,
        },
    ];
    let err_31 = compile_circuit(&vcvs_cv, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_31.code(), MnaErrorCode::CtrlVCvLoop);
    assert!(err_31.witness_branches().iter().any(|b| b == "E10"));
    assert!(err_31.witness_branches().iter().any(|b| b == "C12"));

    // 3.2 Five-node CCVS C-V loop (sensing inductor L34)
    let ccvs_cv = vec![
        Element::simple_cap("C12", NodeId(1), NodeId(2), 1e-6),
        Element::simple_cap("C20", NodeId(2), NodeId(0), 1e-6),
        Element::simple_ind("L34", NodeId(3), NodeId(4), 10e-6),
        r_el("R40", 4, 0, 100.0),
        r_el("R30", 3, 0, 100.0),
        Element::Ccvs {
            id: "H10".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_elem_id: "L34".to_string(),
            rm_ohm: 50.0,
        },
    ];
    let err_32 = compile_circuit(&ccvs_cv, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_32.code(), MnaErrorCode::CtrlVCvLoop);
    assert!(err_32.witness_branches().iter().any(|b| b == "H10"));
    assert!(err_32.witness_branches().iter().any(|b| b == "C12"));
    assert!(err_32.witness_branches().iter().any(|b| b == "C20"));

    // 3.3 Four-node VCCS L-I cutset
    let vccs_li = vec![
        Element::simple_ind("L10", NodeId(1), NodeId(0), 10e-6),
        Element::simple_ind("L12", NodeId(1), NodeId(2), 10e-6),
        Element::simple_cap("C20", NodeId(2), NodeId(0), 1e-6),
        r_el("R30", 3, 0, 100.0),
        Element::Vccs {
            id: "G13".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(3),
            ctrl_pos: NodeId(2),
            ctrl_neg: NodeId(0),
            gm_s: 1e-3,
        },
    ];
    let err_33 = compile_circuit(&vccs_li, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_33.code(), MnaErrorCode::CtrlLICutsetIndex2);
    assert!(err_33.witness_branches().iter().any(|b| b == "G13"));

    // 3.4 Four-node CCCS L-I cutset (sensing L12)
    let cccs_li = vec![
        Element::simple_ind("L10", NodeId(1), NodeId(0), 10e-6),
        Element::simple_ind("L12", NodeId(1), NodeId(2), 10e-6),
        r_el("R20", 2, 0, 100.0),
        r_el("R30", 3, 0, 100.0),
        Element::Cccs {
            id: "F13".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(3),
            ctrl_elem_id: "L12".to_string(),
            gain: 2.0,
        },
    ];
    let err_34 = compile_circuit(&cccs_li, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_34.code(), MnaErrorCode::CtrlLICutsetIndex2);
    assert!(err_34.witness_branches().iter().any(|b| b == "F13"));

    // 3.5 Five-node controlled current path unsatisfied + unsupported Vs current dep
    let path_unsat = vec![
        v_dc("Vs34", 3, 4, 1.0),
        r_el("R10", 1, 0, 100.0),
        r_el("R20", 2, 0, 100.0),
        r_el("R30", 3, 0, 100.0),
        r_el("R40", 4, 0, 100.0),
        Element::Cccs {
            id: "Ic12".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(2),
            ctrl_elem_id: "Vs34".to_string(),
            gain: 1.0,
        },
    ];
    let exp = expand_elements(&path_unsat).unwrap();
    let rep = check_topology(
        &exp,
        AnalysisKind::Ac,
        GminPolicy::StrictError,
        TopologyCheckMode::StrictIndex1,
    );
    assert!(rep
        .errors
        .iter()
        .any(|e| e.code == MnaErrorCode::CtrlPathUnsat));
    assert!(rep
        .errors
        .iter()
        .any(|e| e.code == MnaErrorCode::CtrlDepUnsupported));

    // Invalid mutual coupling |k| = 1.0 -> InvalidMutualCoupling
    let bad_k = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("R1", 1, 2, 10.0),
        Element::simple_ind("L1", NodeId(2), NodeId(0), 10e-6),
        Element::simple_ind("L2", NodeId(3), NodeId(0), 40e-6),
        r_el("R2", 3, 0, 100.0),
        Element::MutualInductance {
            id: "K12".to_string(),
            l1_id: "L1".to_string(),
            l2_id: "L2".to_string(),
            coupling_k: 1.0,
        },
    ];
    let err_k = compile_circuit(&bad_k, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_k.code(), MnaErrorCode::InvalidMutualCoupling);

    // Algebraic positive-feedback unity VCVS singularity (v1 - v1 = 0) -> ZeroPivot/NearSingular, never NaN
    let alg_sing = vec![
        r_el("R1", 1, 0, 1e3),
        Element::Vcvs {
            id: "E_pos".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gain: 1.0,
        },
    ];
    let mna_s = compile_circuit(&alg_sing, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let res_s = solve_dc(&mna_s, &LinearSolverConfig::default()).unwrap_err();
    assert!(matches!(
        res_s.code(),
        MnaErrorCode::ZeroPivot | MnaErrorCode::NearSingular
    ));
}

#[test]
fn codex_a_and_mna1_ruiz_dot2_ill_conditioned_and_zero_row() {
    // Codex A §5 & Test 6: C=1e-12, R_leak=1e9, ESR=1e-6, h=1e-3 (gc=1e-9), diagonal shrunk to 1e-15.
    let gc = 1e-15;
    let g_esr = 1e6;
    let mat = DenseMatrix::from_row_major(
        4,
        vec![
            gc,
            -gc,
            0.0,
            0.0,
            -gc,
            gc + 1e-9 + g_esr,
            -g_esr,
            0.0,
            0.0,
            -g_esr,
            g_esr,
            1.0,
            0.0,
            0.0,
            1.0,
            0.0,
        ],
    )
    .unwrap();
    let x_true = [0.3, 0.2, 0.1, 1e5];
    let mut b = vec![0.0; 4];
    for r in 0..4 {
        for c in 0..4 {
            b[r] += mat.get(r, c) * x_true[c];
        }
    }

    // Without Ruiz: raw pivot ratio triggers NearSingular.
    let mut cfg_no_ruiz = LinearSolverConfig::default();
    cfg_no_ruiz.ruiz_max_iters = 0;
    let err_raw = LinearFactor::factor_dense(&mat, &cfg_no_ruiz).unwrap_err();
    assert_eq!(err_raw.code(), MnaErrorCode::NearSingular);

    // With Pow2-Ruiz + Dot2-IR: passes original-scale residual & Skeel gate cleanly!
    let cfg = LinearSolverConfig::default();
    let fac = LinearFactor::factor_dense(&mat, &cfg).unwrap();
    let (x_sol, diag) = fac.solve(&b, &cfg).unwrap();
    assert!(diag.residual_inf < 1e-14, "res={:.3e}", diag.residual_inf);
    assert!(diag.skeel_bwd_err < 1e-14, "skeel={:.3e}", diag.skeel_bwd_err);
    for i in 0..4 {
        let rel = (x_sol[i] - x_true[i]).abs() / x_true[i].abs().max(1.0);
        assert!(rel < 1e-11, "i={i} rel={rel:.3e}");
    }

    // All-zero row unconditionally triggers ZeroPivot even with Ruiz enabled.
    let mut mat_zero = mat;
    for c in 0..4 {
        mat_zero.data[c] = 0.0;
    }
    let err_z = LinearFactor::factor_dense(&mat_zero, &cfg).unwrap_err();
    assert_eq!(err_z.code(), MnaErrorCode::ZeroPivot);

    // MNA-1 G3: 1 TOhm opto-sensor node + 2 pA coupled via 10 nS VCCS to 1 uOhm copper bus.
    let g3_net = vec![
        r_el("R_iso_gnd", 1, 0, 1e12),
        r_el("R_iso_bus", 1, 2, 1e12),
        i_dc("I_photo", 0, 1, 2e-12), // 2 pA injected INTO node 1
        Element::Vccs {
            id: "G_leak".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gm_s: 1e-8,
        },
        r_el("R_cu", 2, 3, 1e-6),
        v_dc("Vs", 3, 0, 1.0),
    ];
    let mna_g3 = compile_circuit(&g3_net, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let sol_g3 = solve_dc(&mna_g3, &cfg).unwrap();
    // Exact KCL truth:
    // (2e-12)*v1 - 1e-12*v2 = 2e-12  =>  v1 = 1 + 0.5*v2
    // -1e-12*v1 + 1e-8*v1 + (1e-12 + 1e6)*v2 = 1e6*1.0
    // => (1e6 + 0.5e-8 + 0.5e-12)*v2 = 1e6 - 1e-8 + 1e-12 => v2 ~ 0.999999999999985
    let v1 = sol_g3.node_voltage(NodeId(1));
    let v2 = sol_g3.node_voltage(NodeId(2));
    let v2_exact = (1e6 - 1e-8 + 1e-12) / (1e6 + 0.5e-8 + 0.5e-12);
    let v1_exact = 1.0 + 0.5 * v2_exact;
    assert!((v1 - v1_exact).abs() / v1_exact < 1e-13, "v1={v1} exact={v1_exact}");
    assert!((v2 - v2_exact).abs() / v2_exact < 1e-13, "v2={v2} exact={v2_exact}");
    assert!(sol_g3.diagnostics.skeel_bwd_err < 1e-14);
}

#[test]
fn codex_b1_rc_breakpoint_ssp_and_stiff_filtered_lte() {
    // 1) Breakpoint before step stays 0; right-side 1V step with h/tau=1000 BE gives 1000/1001 V.
    let rc_bp = vec![
        Element::VoltageSource {
            id: "Vs".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ZERO,
            tran: Waveform::Pwl(vec![(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (1001.0, 1.0)]),
        },
        r_el("R1", 1, 2, 1.0),
        Element::simple_cap("C1", NodeId(2), NodeId(0), 1.0),
    ];
    let mna = compile_circuit(&rc_bp, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 1001.0;
    cfg.h_init = 1000.0;
    cfg.h_max = 1000.0;
    cfg.fixed_step = true;
    cfg.use_dc_op_init = true;
    cfg.be_startup_steps = 1;
    let res = solve_transient(&mna, &cfg).unwrap();
    // Sample at t=1.0 (before jump) must be 0.0; sample at t=1001.0 (after h/tau=1000 BE) must be 1000/1001.
    let at_bp = res
        .samples
        .iter()
        .find(|s| (s.t - 1.0).abs() < 1e-9)
        .expect("must hit t=1.0 breakpoint");
    assert!(at_bp.node_voltage(NodeId(2)).abs() < 1e-14);
    let at_end = res.samples.last().unwrap();
    assert!((at_end.t - 1001.0).abs() < 1e-9);
    let v_end = at_end.node_voltage(NodeId(2));
    assert!(
        (v_end - 1000.0 / 1001.0).abs() < 1e-12,
        "v_end={v_end}, expected={}",
        1000.0 / 1001.0
    );

    // 2) SSP boundary: |Phi(-R)| < 1e-14 and Phi(-R - 1e-6) < 0, where R = 1 + sqrt(2).
    let r_ssp = 1.0 + std::f64::consts::SQRT_2;
    let mut sys = LinDaeSystem::from_triplets(1, vec![(0, 0, 1.0)], vec![(0, 0, 1.0)]).unwrap();
    let lcfg = LinearSolverConfig::default();
    let z0 = [0.0];
    let (x_at_r, _) = trbdf2_trial(&mut sys, &[1.0], [&z0, &z0, &z0], r_ssp, false, &lcfg).unwrap();
    assert!(x_at_r[0].abs() < 1e-14, "Phi(-R)={}", x_at_r[0]);
    let (x_past_r, _) =
        trbdf2_trial(&mut sys, &[1.0], [&z0, &z0, &z0], r_ssp + 1e-6, false, &lcfg).unwrap();
    assert!(x_past_r[0] < 0.0, "Phi(-R-1e-6)={}", x_past_r[0]);

    // 3) Unit initial deviation at z = -1000: filtered LTE must match 1.59310235813 within 1e-9.
    let (_, e_opt) = trbdf2_trial(&mut sys, &[1.0], [&z0, &z0, &z0], 1000.0, false, &lcfg).unwrap();
    let e_filt = e_opt.unwrap()[0];
    assert!(
        (e_filt - 1.593_102_358_13).abs() < 1e-9,
        "e_filt={e_filt:.12}"
    );
}

#[test]
fn codex_b1_singular_mass_matrix_single_lu_and_reduced_ode_equivalence() {
    // C = diag(2, -3, 0), G = [[1, 1, -1], [1, 0, 0], [-1, 0, 2]], s(t) = (t^2, 0, t)^T
    // x0 = (1, 0.25, 0.5)^T, t0 = 0, h = 0.125.
    let g_trips = vec![
        (0, 0, 1.0),
        (0, 1, 1.0),
        (0, 2, -1.0),
        (1, 0, 1.0),
        (2, 0, -1.0),
        (2, 2, 2.0),
    ];
    let c_trips = vec![(0, 0, 2.0), (1, 1, -3.0)];
    let mut dae = LinDaeSystem::from_triplets(3, g_trips, c_trips).unwrap();
    let lcfg = LinearSolverConfig::default();

    let h = 0.125;
    let tm = transient::TRBDF2_GAMMA * h;
    let s0 = [0.0, 0.0, 0.0];
    let sm = [tm * tm, 0.0, tm];
    let s1 = [h * h, 0.0, h];
    let x0 = [1.0, 0.25, 0.5];

    dae.reset_counters();
    let (x1, e_opt) = trbdf2_trial(&mut dae, &x0, [&s0, &sm, &s1], h, false, &lcfg).unwrap();
    let e1 = e_opt.unwrap();
    assert_eq!((dae.factor_count, dae.solve_count), (1, 3));

    // Eliminating x[2] = (t + x[0]) / 2 gives reduced 2x2 ODE:
    // 2 x0' + 0.5 x0 + x1 = t^2 + 0.5 t;  -3 x1' + x0 = 0
    let mut ode = LinDaeSystem::from_triplets(
        2,
        vec![(0, 0, 0.5), (0, 1, 1.0), (1, 0, 1.0)],
        vec![(0, 0, 2.0), (1, 1, -3.0)],
    )
    .unwrap();
    let rs0 = [0.0, 0.0];
    let rsm = [tm * tm + 0.5 * tm, 0.0];
    let rs1 = [h * h + 0.5 * h, 0.0];
    let (rx1, re_opt) =
        trbdf2_trial(&mut ode, &[1.0, 0.25], [&rs0, &rsm, &rs1], h, false, &lcfg).unwrap();
    let re1 = re_opt.unwrap();

    assert!((x1[0] - rx1[0]).abs() < 1e-13);
    assert!((x1[1] - rx1[1]).abs() < 1e-13);
    assert!((x1[2] - 0.5 * (h + x1[0])).abs() < 1e-13);
    assert!((e1[0] - re1[0]).abs() < 1e-13);
    assert!((e1[1] - re1[1]).abs() < 1e-13);
}

#[test]
fn codex_b1_lossless_lc_100_cycles_trbdf2_vs_trapezoidal() {
    // Lossless LC: L = 1 H, C = 1 F, v(0) = 1 V, i_L(0) = 0 A; 100 pts/cycle for 100 cycles.
    let lc = vec![
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 1.0,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(1.0),
        },
        Element::Inductor {
            id: "L1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            inductance_h: 1.0,
            dcr_ohm: 0.0,
            c_par_f: 0.0,
            q_factor: 0.0,
            i_init: Some(0.0),
        },
    ];
    let mna = compile_circuit(&lc, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let period = 2.0 * std::f64::consts::PI;
    let h = period / 100.0;
    let t_stop = 100.0 * period;

    // 1) TR-BDF2: E_{j+1} <= E_j*(1 + 1e-12), final E/E0 within 1e-9 of 0.99885445071, single LU!
    let mut cfg_tb = TransientConfig::default();
    cfg_tb.t_stop = t_stop;
    cfg_tb.h_init = h;
    cfg_tb.h_max = h;
    cfg_tb.fixed_step = true;
    cfg_tb.use_dc_op_init = false;
    cfg_tb.be_startup_steps = 0;
    cfg_tb.method = TransientMethod::TrBdf2;
    let res_tb = solve_transient(&mna, &cfg_tb).unwrap();
    assert_eq!(res_tb.factor_count, 1, "fixed-step TR-BDF2 must reuse 1 LU");
    let e0 = 0.5;
    let mut prev_e = e0;
    for s in res_tb.samples.iter().skip(1) {
        let v = s.node_voltage(NodeId(1));
        let i = s.branch_current(&mna, "L1").unwrap();
        let e = 0.5 * (v * v + i * i);
        assert!(e <= prev_e * (1.0 + 1e-12), "energy increased: {e} > {prev_e}");
        prev_e = e;
    }
    let ratio_tb = prev_e / e0;
    assert!(
        (ratio_tb - 0.998_854_450_71).abs() < 1e-9,
        "ratio_tb={ratio_tb:.12}"
    );

    // 2) Trapezoidal: exact energy conservation |E_end/E0 - 1| < 1e-9.
    let mut cfg_tr = cfg_tb;
    cfg_tr.method = TransientMethod::Trapezoidal;
    let res_tr = solve_transient(&mna, &cfg_tr).unwrap();
    let last_tr = res_tr.samples.last().unwrap();
    let v_tr = last_tr.node_voltage(NodeId(1));
    let i_tr = last_tr.branch_current(&mna, "L1").unwrap();
    let ratio_tr = (0.5 * (v_tr * v_tr + i_tr * i_tr)) / e0;
    assert!((ratio_tr - 1.0).abs() < 1e-9, "ratio_tr={ratio_tr:.12}");
}

#[test]
fn codex_b2_stiff_damping_order_and_imaginary_axis_unit_circle() {
    // 1) Codex B2 §4: h=1, u' = -rho*u, u0=1, rho = 1e5 vs 1e6 -> damping slope ~ 1.0 (0.99996) & negative sign.
    let lcfg = LinearSolverConfig::default();
    let z0 = [0.0];
    let mut s1 = LinDaeSystem::from_triplets(1, vec![(0, 0, 1e5)], vec![(0, 0, 1.0)]).unwrap();
    let (u5, _) = trbdf2_trial(&mut s1, &[1.0], [&z0, &z0, &z0], 1.0, false, &lcfg).unwrap();
    let mut s2 = LinDaeSystem::from_triplets(1, vec![(0, 0, 1e6)], vec![(0, 0, 1.0)]).unwrap();
    let (u6, _) = trbdf2_trial(&mut s2, &[1.0], [&z0, &z0, &z0], 1.0, false, &lcfg).unwrap();

    assert!(u5[0] < 0.0 && u6[0] < 0.0, "u5={}, u6={}", u5[0], u6[0]);
    let slope = (u5[0].abs() / u6[0].abs()).log10();
    assert!((slope - 1.0).abs() < 1e-3, "stiff damping slope={slope:.6}");

    // 2) Imaginary-axis 2D lossless oscillator gain scan |Phi(i*y)| <= 1 + 1e-12 across y in {0.1..50}.
    let mut osc = LinDaeSystem::from_triplets(
        2,
        vec![(0, 1, -1.0), (1, 0, 1.0)],
        vec![(0, 0, 1.0), (1, 1, 1.0)],
    )
    .unwrap();
    let z2 = [0.0, 0.0];
    for &y in &[0.1, 0.5, 1.0, 2.0, 5.0, 20.0, 50.0] {
        let (x1, _) = trbdf2_trial(&mut osc, &[1.0, 0.0], [&z2, &z2, &z2], y, false, &lcfg).unwrap();
        let gain = (x1[0] * x1[0] + x1[1] * x1[1]).sqrt();
        assert!(gain <= 1.0 + 1e-12, "unstable on imag axis at y={y}: gain={gain}");
    }
}

#[test]
fn mna1_g4_stiff_1e6_rc_step_no_ringing() {
    // R1=1 Ohm, C1=1 nF (tau1=1 ns); R2=1 kOhm, C2=1 uF (tau2=1 ms); Vs=1V step, h=50 us.
    let net = vec![
        v_dc("Vs", 1, 0, 1.0),
        r_el("R1", 1, 2, 1.0),
        Element::simple_cap("C1", NodeId(2), NodeId(0), 1e-9),
        r_el("R2", 2, 3, 1e3),
        Element::simple_cap("C2", NodeId(3), NodeId(0), 1e-6),
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 5e-4;
    cfg.h_init = 50e-6;
    cfg.h_max = 50e-6;
    cfg.fixed_step = true;
    cfg.use_dc_op_init = false;
    cfg.be_startup_steps = 1;
    cfg.method = TransientMethod::TrBdf2;
    let res = solve_transient(&mna, &cfg).unwrap();
    for s in res.samples.iter().skip(1) {
        let v1 = s.node_voltage(NodeId(2));
        assert!(
            v1 > 0.99 && v1 <= 1.0 + 1e-5,
            "stiff ringing detected at t={}: v1={v1}",
            s.t
        );
    }
}

#[test]
fn mna1_g6_mutual_inductance_k099_and_four_controlled_sources() {
    // (a) Coupled transformer: L1=10uH, L2=40uH, k=0.99 (M=19.8uH), R1=1 Ohm, R2=100 Ohm, f=100 kHz.
    let xfmr = vec![
        Element::VoltageSource {
            id: "Vs".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ONE,
            tran: Waveform::Dc(0.0),
        },
        r_el("R1", 1, 2, 1.0),
        Element::simple_ind("L1", NodeId(2), NodeId(0), 10e-6),
        Element::simple_ind("L2", NodeId(3), NodeId(0), 40e-6),
        r_el("R2", 3, 0, 100.0),
        Element::MutualInductance {
            id: "K12".to_string(),
            l1_id: "L1".to_string(),
            l2_id: "L2".to_string(),
            coupling_k: 0.99,
        },
    ];
    let mna = compile_circuit(&xfmr, AnalysisKind::Ac, GminPolicy::StrictError).unwrap();
    let f = 100e3;
    let ac = solve_ac_sweep(&mna, &[f], &LinearSolverConfig::default()).unwrap();
    let v_sec = ac.points[0].node_voltage(NodeId(3));

    // Exact analytical 2x2 impedance solution:
    // (R1 + jwL1) I1 + jwM I2 = 1;  jwM I1 + (R2 + jwL2) I2 = 0;  V_sec = -I2 * R2.
    let w = 2.0 * std::f64::consts::PI * f;
    let z11 = Complex64::new(1.0, w * 10e-6);
    let z22 = Complex64::new(100.0, w * 40e-6);
    let zm = Complex64::new(0.0, w * 0.99 * (10e-6_f64 * 40e-6_f64).sqrt());
    let i2 = (-zm) / (z11 * z22 - zm * zm);
    let v_exact = -(i2.scale(100.0));
    let err = (v_sec - v_exact).abs();
    assert!(
        err < 1e-12,
        "k=0.99 mutual err={err:.3e}, got=({:.6},{:.6}), exact=({:.6},{:.6})",
        v_sec.re,
        v_sec.im,
        v_exact.re,
        v_exact.im
    );
    // Cross-check against MNA-1 G6 numerical value (1.862917 + 0.276130j V)
    assert!((v_sec.re - 1.862_917).abs() < 1e-5 && (v_sec.im - 0.276_130).abs() < 1e-5);

    // (b) Cascade combining VCVS(E) + VCCS(G) + CCCS(F) + CCVS(H) + 0V sense source.
    let cascade = vec![
        v_dc("Vin", 1, 0, 2.0),
        // E1: v2 = 3 * v1 = 6 V
        Element::Vcvs {
            id: "E1".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gain: 3.0,
        },
        r_el("R2", 2, 3, 100.0),
        v_dc("Vsense", 3, 0, 0.0), // senses I_sense = v2/100 = 0.06 A
        // G1: draws gm*v2 = 0.01*6 = 0.06 A from node 4 to GND; F1 injects 2*I_sense = 0.12 A from node 0->4 (into 4)
        // Net into node 4 = 0.12 - 0.06 = 0.06 A through R4=50 Ohm => v4 = 3.0 V
        Element::Vccs {
            id: "G1".to_string(),
            n_pos: NodeId(4),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(2),
            ctrl_neg: NodeId(0),
            gm_s: 0.01,
        },
        Element::Cccs {
            id: "F1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(4),
            ctrl_elem_id: "Vsense".to_string(),
            gain: 2.0,
        },
        r_el("R4", 4, 0, 50.0),
        // H1: v5 = 25 * I_sense = 1.5 V
        Element::Ccvs {
            id: "H1".to_string(),
            n_pos: NodeId(5),
            n_neg: NodeId(0),
            ctrl_elem_id: "Vsense".to_string(),
            rm_ohm: 25.0,
        },
        r_el("R5", 5, 0, 1e3),
    ];
    let mna_c = compile_circuit(&cascade, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let dc_c = solve_dc(&mna_c, &LinearSolverConfig::default()).unwrap();
    assert!((dc_c.node_voltage(NodeId(2)) - 6.0).abs() < 1e-13);
    assert!((dc_c.node_voltage(NodeId(4)) - 3.0).abs() < 1e-13);
    assert!((dc_c.node_voltage(NodeId(5)) - 1.5).abs() < 1e-13);
}

#[test]
fn mna1_g7_dual_tier_dense_vs_sparse_n256_pdn_consistency() {
    // 16x16 2D PDN resistor+inductor mesh (256 nodes + VRM source + branch inductors => N > 256).
    let mut elems = Vec::new();
    let grid = 16usize;
    let nid = |r: usize, c: usize| -> usize { r * grid + c + 1 };
    elems.push(v_dc("V_vrm", nid(0, 0), 0, 1.2));
    for r in 0..grid {
        for c in 0..grid {
            let u = nid(r, c);
            if c + 1 < grid {
                elems.push(r_el(&format!("Rh_{r}_{c}"), u, nid(r, c + 1), 0.05));
            }
            if r + 1 < grid {
                elems.push(r_el(&format!("Rv_{r}_{c}"), u, nid(r + 1, c), 0.05));
            }
            if (r + c) % 5 == 0 {
                elems.push(r_el(&format!("Rload_{r}_{c}"), u, 0, 10.0));
            }
        }
    }
    let mna = compile_circuit(&elems, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    assert!(mna.dim > SPARSE_THRESHOLD);

    let mut cfg_sparse = LinearSolverConfig::default();
    cfg_sparse.backend = SolverBackend::Auto;
    let sol_sp = solve_dc(&mna, &cfg_sparse).unwrap();
    assert_eq!(sol_sp.diagnostics.backend_used, SolverBackend::SparseCsc);

    let mut cfg_dense = LinearSolverConfig::default();
    cfg_dense.backend = SolverBackend::DensePartial;
    let sol_dn = solve_dc(&mna, &cfg_dense).unwrap();

    let max_diff = sol_sp
        .x
        .iter()
        .zip(sol_dn.x.iter())
        .map(|(a, b)| (a - b).abs())
        .fold(0.0f64, f64::max);
    assert!(max_diff < 1e-12, "dense vs sparse diff={max_diff:.3e}");
}

/// Build one channel of the 8-channel SDR BPF (`IN -> C_in1 -> A -> C_in2 -> B -> L_ser -> C -> C_out -> OUT`,
/// `A -> L_shunt -> GND`, `B -> C_shunt1 -> GND`, `C -> C_shunt2 -> GND`).
/// Optional synthetic switch parasitics `(r_on_ohm, c_port_f)` are strictly for sensitivity fixtures.
fn build_sdr_bpf_channel(
    c_in1: f64,
    l_shunt: f64,
    c_in2: f64,
    c_shunt1: f64,
    l_ser: f64,
    c_shunt2: f64,
    q_factor: f64,
    synth_switch: Option<(f64, f64)>,
) -> (Vec<Element>, PortSpec, PortSpec) {
    // Nodes: 1=IN_bpf, 2=A, 3=B, 4=C, 5=OUT_bpf; optional 6=PORT1_ext, 7=PORT2_ext
    let mut elems = vec![
        Element::simple_cap("C_in1", NodeId(1), NodeId(2), c_in1),
        Element::Inductor {
            id: "L_shunt".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            inductance_h: l_shunt,
            dcr_ohm: 0.0,
            c_par_f: 0.0,
            q_factor,
            i_init: None,
        },
        Element::simple_cap("C_in2", NodeId(2), NodeId(3), c_in2),
        Element::simple_cap("C_shunt1", NodeId(3), NodeId(0), c_shunt1),
        Element::Inductor {
            id: "L_ser".to_string(),
            n_pos: NodeId(3),
            n_neg: NodeId(4),
            inductance_h: l_ser,
            dcr_ohm: 0.0,
            c_par_f: 0.0,
            q_factor,
            i_init: None,
        },
        Element::simple_cap("C_shunt2", NodeId(4), NodeId(0), c_shunt2),
        Element::simple_cap("C_out", NodeId(4), NodeId(5), 100e-9),
    ];

    if let Some((r_on, c_port)) = synth_switch {
        // Synthetic switch-parasitic sensitivity fixture (NOT datasheet-measured SN74CBT3253C).
        elems.push(r_el("R_sw_in", 6, 1, r_on));
        elems.push(Element::simple_cap("C_sw_in", NodeId(1), NodeId(0), c_port));
        elems.push(r_el("R_sw_out", 5, 7, r_on));
        elems.push(Element::simple_cap("C_sw_out", NodeId(5), NodeId(0), c_port));
        (
            elems,
            PortSpec {
                n_pos: NodeId(6),
                n_neg: NodeId(0),
                z0_ohm: 50.0,
            },
            PortSpec {
                n_pos: NodeId(7),
                n_neg: NodeId(0),
                z0_ohm: 50.0,
            },
        )
    } else {
        (
            elems,
            PortSpec {
                n_pos: NodeId(1),
                n_neg: NodeId(0),
                z0_ohm: 50.0,
            },
            PortSpec {
                n_pos: NodeId(5),
                n_neg: NodeId(0),
                z0_ohm: 50.0,
            },
        )
    }
}

#[test]
fn mna2_sdr_8ch_bpf_all_channels_sparam_and_perf() {
    // Exact 8-channel SDR schematic table: (name, C_in1, L_shunt, C_in2, C_shunt1, L_ser, C_shunt2, f0_q80_mhz)
    let channels: [(&str, f64, f64, f64, f64, f64, f64, f64); 8] = [
        ("Ch1", 1.8e-9, 2.2e-6, 1.8e-9, 1.2e-9, 3.3e-6, 1.2e-9, 2.6071),
        ("Ch2_1u5", 1.2e-9, 1.5e-6, 1.2e-9, 680e-12, 1.5e-6, 680e-12, 4.5505),
        ("Ch3", 680e-12, 820e-9, 680e-12, 390e-12, 1.0e-6, 390e-12, 7.6956),
        ("Ch4", 390e-12, 470e-9, 390e-12, 270e-12, 680e-9, 270e-12, 12.1883),
        ("Ch5", 270e-12, 330e-9, 270e-12, 180e-12, 470e-9, 180e-12, 17.6986),
        ("Ch6", 180e-12, 220e-9, 180e-12, 120e-12, 330e-9, 120e-12, 26.1152),
        ("Ch7", 120e-12, 150e-9, 120e-12, 100e-12, 220e-9, 100e-12, 36.9390),
        ("Ch8", 100e-12, 100e-9, 100e-12, 56e-12, 150e-9, 56e-12, 55.2925),
    ];
    let freqs = logspace_hz(0.5e6, 150e6, 401).unwrap();
    let cfg = LinearSolverConfig::default();

    let t0 = Instant::now();
    for &(name, ci1, ls, ci2, cs1, lser, cs2, exp_f0_mhz) in &channels {
        // 1) Lossless Q = inf: strict passivity/energy conservation < 1e-12 & reciprocity < 1e-12
        let (el_inf, p1, p2) = build_sdr_bpf_channel(ci1, ls, ci2, cs1, lser, cs2, 0.0, None);
        let res_inf = solve_sparam2(&el_inf, p1, p2, &freqs, &cfg).unwrap();
        assert!(res_inf
            .evidence
            .missing_evidence
            .iter()
            .any(|m| m == "inductorQOrDcr"));
        assert!(!res_inf.evidence.scope_limitations.is_empty());

        let mut max_energy_err = 0.0f64;
        let mut max_recip_err = 0.0f64;
        for pt in &res_inf.points {
            let e_err = (pt.s11.norm_sqr() + pt.s21.norm_sqr() - 1.0).abs();
            let r_err = (pt.s21 - pt.s12).abs();
            max_energy_err = max_energy_err.max(e_err);
            max_recip_err = max_recip_err.max(r_err);
        }
        assert!(
            max_energy_err < 1e-12,
            "{name} lossless energy err={max_energy_err:.3e}"
        );
        assert!(
            max_recip_err < 1e-12,
            "{name} reciprocity err={max_recip_err:.3e}"
        );

        // 2) Finite toroid Q = 80 golden center frequency check across ALL 8 channels
        let (el_q80, p1, p2) = build_sdr_bpf_channel(ci1, ls, ci2, cs1, lser, cs2, 80.0, None);
        let res_q80 = solve_sparam2(&el_q80, p1, p2, &freqs, &cfg).unwrap();
        let f0_mhz = res_q80.f0_hz * 1e-6;
        assert!(
            (f0_mhz - exp_f0_mhz).abs() < 0.03 * exp_f0_mhz.max(1.0) && (f0_mhz - exp_f0_mhz).abs() < 0.15,
            "{name} Q=80 f0={f0_mhz:.4} MHz vs expected {exp_f0_mhz:.4} MHz"
        );

        if name == "Ch1" {
            assert!((f0_mhz - 2.6071).abs() < 0.005, "Ch1 f0={f0_mhz:.4}");
            assert!((res_q80.il_f0_db - 0.912).abs() < 0.02, "Ch1 IL={:.3}", res_q80.il_f0_db);
        } else if name == "Ch2_1u5" {
            assert!(
                (res_q80.s11_f0_db - (-23.66)).abs() < 0.05,
                "Ch2(1.5uH) S11@f0={:.3}",
                res_q80.s11_f0_db
            );
            assert!(
                (res_q80.il_f0_db - 0.189).abs() < 0.02,
                "Ch2(1.5uH) IL@f0={:.3}",
                res_q80.il_f0_db
            );
        } else if name == "Ch8" {
            assert!((f0_mhz - 55.2925).abs() < 0.08, "Ch8 f0={f0_mhz:.4}");
            assert!((res_q80.il_f0_db - 0.917).abs() < 0.02, "Ch8 IL={:.3}", res_q80.il_f0_db);
        }
    }
    let _elapsed = t0.elapsed();

    // Synthetic switch-parasitic sensitivity fixture on Ch8 (5 Ohm, 18 pF — synthetic, not datasheet-measured).
    let (el_sw, p1_sw, p2_sw) = build_sdr_bpf_channel(
        100e-12,
        100e-9,
        100e-12,
        56e-12,
        150e-9,
        56e-12,
        80.0,
        Some((5.0, 18e-12)),
    );
    let res_sw = solve_sparam2(&el_sw, p1_sw, p2_sw, &freqs, &cfg).unwrap();
    assert!(
        (res_sw.il_f0_db - 2.195).abs() < 0.02,
        "Ch8 synth switch IL@f0={:.4}",
        res_sw.il_f0_db
    );
}

#[test]
fn mna2_tian_fig9_probe_flip_invariance_and_sign_guard() {
    // Tian (2001) Fig. 9: Rx=200k, Rf=100k, Rin=50k, Rout=1M, gm=1mS.
    // Nodes: 1=in (Rin||Rx to GND, Rf to node 3), 2=out_e (Rout to GND, gm from node 1), 3=fb_f (Rf to node 1).
    let fig9 = vec![
        r_el("Rx", 1, 0, 200e3),
        r_el("Rin", 1, 0, 50e3),
        r_el("Rf", 1, 3, 100e3),
        r_el("Rout", 2, 0, 1e6),
        // Inverting amplifier: positive v1 pulls current +gm*v1 OUT of node 2 to GND.
        Element::Vccs {
            id: "Gm".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gm_s: 1e-3,
        },
    ];
    let cfg = LinearSolverConfig::default();
    let freqs = [1e3];

    // Forward probe: e=3 (forward input into Rf->in->gm), f=2 (feedback return at gm output)
    let fwd = solve_tian_ac(&fig9, NodeId(3), NodeId(2), &freqs, &cfg).unwrap();
    assert_eq!((fwd.factor_count, fwd.solve_count), (1, 2));
    let t_fwd = fwd.points[0].t_true.re;
    assert!(
        (t_fwd - 35.087_719).abs() < 1e-4,
        "Tian Fig.9 fwd T_true={t_fwd:.6}"
    );
    assert!(fwd.points[0].t_true.im.abs() < 1e-12);
    assert!((fwd.points[0].t_normal.re - 35.087_719).abs() < 1e-4);

    // Flipped probe: e=2, f=3 -> T_true strictly invariant while Middlebrook T_normal collapses to 0!
    let rev = solve_tian_ac(&fig9, NodeId(2), NodeId(3), &freqs, &cfg).unwrap();
    let t_rev = rev.points[0].t_true.re;
    assert!(
        (t_rev - 35.087_719).abs() < 1e-4,
        "Tian Fig.9 rev T_true={t_rev:.6}"
    );
    assert!(
        rev.points[0].t_normal.abs() < 1e-10,
        "Middlebrook should collapse on flipped probe: {:?}",
        rev.points[0].t_normal
    );

    // Sign-inversion guard: forgetting i_f = -I_Vinj^{MNA} flips A and B signs and destroys Eq.30!
    // Using exact Fig. 9 ABCD values: A = -2007/2057, B = 50/(2057*1e6)... verify flipped signs != 35.0877.
    let a = Complex64::from_real(-2007.0 / 2057.0);
    let b = Complex64::from_real(50.0 / (2057.0 * 7.0 * 1e6) * 7.0);
    let c = Complex64::from_real(7.0e6 / 2057.0);
    let d = Complex64::from_real(7.0 / 2057.0);
    let (t_ok, _, _) = compute_tian_from_abcd(a, b, c, d);
    let (t_bad, _, _) = compute_tian_from_abcd(-a, -b, c, d);
    assert!((t_ok.re - 35.087_719).abs() < 1e-3);
    assert!(
        (t_bad.re - 35.087_719).abs() > 10.0,
        "missing sign inversion must be caught (t_bad={:.4})",
        t_bad.re
    );
}

#[test]
fn mna2_opamp_riso_slyt701_pm_and_masking_ratio() {
    // SLYT701 Fig.36 G=+4 2-pole linear opamp macro:
    // A0=1e5, GBW=80 MHz => fp1=800 Hz, fp2=25 MHz, Ro=90 Ohm, R1=1k, R2=3k, R_iso=100 Ohm, CL=150 pF.
    let a0 = 1e5_f64;
    let gbw = 80e6_f64;
    let fp1 = gbw / a0;
    let fp2 = 25e6_f64;
    let pi2 = 2.0 * std::f64::consts::PI;

    let rp1 = 1e8;
    let gm1 = a0 / rp1; // 1e-3 S
    let cp1 = 1.0 / (pi2 * fp1 * rp1);

    let rp2 = 1e3;
    let gm2 = 1.0 / rp2; // 1e-3 S
    let cp2 = 1.0 / (pi2 * fp2 * rp2);

    // Nodes: 1=vin, 2=vminus, 3=p1, 4=p2, 5=e_out, 6=vopamp, 7=vload, 8=fb_e (probe split)
    let build_opamp = |split_for_tian: bool| -> Vec<Element> {
        let fb_top = if split_for_tian { NodeId(8) } else { NodeId(6) };
        vec![
            v_dc("Vin", 1, 0, 1e-3),
            // Stage 1: gm1*(v+ - v-) INTO node 3 => VCCS from 0 -> 3 (n_pos=0, n_neg=3)
            Element::Vccs {
                id: "Gm1".to_string(),
                n_pos: NodeId(0),
                n_neg: NodeId(3),
                ctrl_pos: NodeId(1),
                ctrl_neg: NodeId(2),
                gm_s: gm1,
            },
            r_el("Rp1", 3, 0, rp1),
            Element::simple_cap("Cp1", NodeId(3), NodeId(0), cp1),
            // Stage 2: gm2*v3 INTO node 4
            Element::Vccs {
                id: "Gm2".to_string(),
                n_pos: NodeId(0),
                n_neg: NodeId(4),
                ctrl_pos: NodeId(3),
                ctrl_neg: NodeId(0),
                gm_s: gm2,
            },
            r_el("Rp2", 4, 0, rp2),
            Element::simple_cap("Cp2", NodeId(4), NodeId(0), cp2),
            // Output buffer + Ro + R_iso + C_L
            Element::Vcvs {
                id: "E_out".to_string(),
                n_pos: NodeId(5),
                n_neg: NodeId(0),
                ctrl_pos: NodeId(4),
                ctrl_neg: NodeId(0),
                gain: 1.0,
            },
            r_el("Ro", 5, 6, 90.0),
            r_el("R_iso", 6, 7, 100.0),
            Element::simple_cap("C_L", NodeId(7), NodeId(0), 150e-12),
            // Feedback divider G=+4 (R2=3k, R1=1k)
            r_el("R2", fb_top.0, 2, 3e3),
            r_el("R1", 2, 0, 1e3),
        ]
    };

    // 1) Tian AC loop stability (break between node 8 and node 6)
    let freqs = logspace_hz(100.0, 200e6, 600).unwrap();
    let tian = solve_tian_ac(
        &build_opamp(true),
        NodeId(8),
        NodeId(6),
        &freqs,
        &LinearSolverConfig::default(),
    )
    .unwrap();
    assert!(
        (tian.pm_deg - 48.70).abs() < 0.25,
        "SLYT701 G=+4 Riso=100 Tian PM={:.3} deg (f0db={:.3} MHz)",
        tian.pm_deg,
        tian.f_0db_hz * 1e-6
    );
    assert!(tian.gm_db.is_infinite(), "expected GM=inf, got {}", tian.gm_db);

    // 2) TR-BDF2 1 mV small-signal step response: verify V(vopamp) vs V(vload) > 2.5x masking ratio!
    let mna_tr = compile_circuit(&build_opamp(false), AnalysisKind::Transient, GminPolicy::StrictError)
        .unwrap();
    let mut tcfg = TransientConfig::default();
    tcfg.t_stop = 250e-9;
    tcfg.h_init = 0.25e-9;
    tcfg.h_max = 0.25e-9;
    tcfg.fixed_step = true;
    tcfg.use_dc_op_init = false;
    tcfg.be_startup_steps = 0;
    let tr = solve_transient(&mna_tr, &tcfg).unwrap();
    assert_eq!(tr.factor_count, 1);

    let st_op = compute_transient_probe_stats("vopamp", &tr.samples, NodeId(6), Some(4e-3));
    let st_ld = compute_transient_probe_stats("vload", &tr.samples, NodeId(7), Some(4e-3));
    let masking_ratio = st_op.overshoot_pct / st_ld.overshoot_pct.max(1e-9);
    assert!(
        (st_op.overshoot_pct - 21.19).abs() < 0.25,
        "OS_vopamp={:.3}%",
        st_op.overshoot_pct
    );
    assert!(
        (st_ld.overshoot_pct - 8.19).abs() < 0.25,
        "OS_vload={:.3}%",
        st_ld.overshoot_pct
    );
    assert!(
        masking_ratio > 2.5,
        "expected masking ratio > 2.5x, got {masking_ratio:.3}x"
    );
}

#[test]
fn mna2_sar_adc_2stage_slaa571a_trbdf2_settling() {
    // SLAA571A ADS8568 2-stage RC charge bucket (stiffness 2.88e5):
    // V_in=1V -> R1=10k -> C1=22nF(1V) -> R2=10k -> C2=22nF(1V) -> Rs1=100 -> Csh=20pF(0V)
    let net = vec![
        v_dc("Vin", 1, 0, 1.0),
        r_el("R1", 1, 2, 10e3),
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            capacitance_f: 22e-9,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(1.0),
        },
        r_el("R2", 2, 3, 10e3),
        Element::Capacitor {
            id: "C2".to_string(),
            n_pos: NodeId(3),
            n_neg: NodeId(0),
            capacitance_f: 22e-9,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(1.0),
        },
        r_el("Rs1", 3, 4, 100.0),
        Element::Capacitor {
            id: "Csh".to_string(),
            n_pos: NodeId(4),
            n_neg: NodeId(0),
            capacitance_f: 20e-12,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(0.0),
        },
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 2.8e-3;
    cfg.h_init = 0.5e-6;
    cfg.h_max = 0.5e-6;
    cfg.fixed_step = true;
    cfg.use_dc_op_init = false;
    cfg.be_startup_steps = 0;
    let res = solve_transient(&mna, &cfg).unwrap();
    assert_eq!(res.factor_count, 1);

    let stat = compute_transient_probe_stats("Vcsh", &res.samples, NodeId(4), Some(1.0));
    let t12_us = stat.t_settle_12b_s.expect("12-bit must settle") * 1e6;
    let t16_us = stat.t_settle_16b_s.expect("16-bit must settle") * 1e6;
    assert!(
        (t12_us - 970.450).abs() / 970.450 < 1e-4,
        "12-bit settle={t12_us:.3} us (expected 970.450 us)"
    );
    assert!(
        (t16_us - 2568.410).abs() / 2568.410 < 1e-4,
        "16-bit settle={t16_us:.3} us (expected 2568.410 us)"
    );
}

#[test]
fn mna2_pdn_10u_100n_antiresonance_peak() {
    let single_10u = vec![Element::Capacitor {
        id: "C10u".to_string(),
        n_pos: NodeId(1),
        n_neg: NodeId(0),
        capacitance_f: 10e-6,
        esr_ohm: 5e-3,
        esl_h: 1.0e-9,
        v_init: None,
    }];
    let par_10u_100n = vec![
        single_10u[0].clone(),
        Element::Capacitor {
            id: "C100n".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 100e-9,
            esr_ohm: 20e-3,
            esl_h: 0.5e-9,
            v_init: None,
        },
    ];
    let port = PortSpec {
        n_pos: NodeId(1),
        n_neg: NodeId(0),
        z0_ohm: 50.0,
    };
    let freqs = logspace_hz(10e3, 1e9, 2001).unwrap();
    let cfg = LinearSolverConfig::default();

    let res_par = solve_pdn_z11(&par_10u_100n, port, &freqs, &cfg).unwrap();
    assert_eq!(res_par.srf_valleys.len(), 2, "expected 2 SRF valleys");
    assert_eq!(res_par.anti_peaks.len(), 1, "expected 1 anti-resonance peak");

    let (f_anti, z_anti) = res_par.anti_peaks[0];
    assert!(
        (f_anti * 1e-6 - 12.9448).abs() < 0.03,
        "f_anti={:.4} MHz",
        f_anti * 1e-6
    );
    assert!(
        (z_anti * 1e3 - 270.827).abs() < 0.5,
        "z_anti={:.3} mOhm",
        z_anti * 1e3
    );

    // Compare against single 10 uF baseline at anti-resonance peak (~3.374x degradation).
    let res_single = solve_pdn_z11(&single_10u, port, &[f_anti], &cfg).unwrap();
    let z_bulk = res_single.points[0].z11.abs();
    let ratio = z_anti / z_bulk;
    assert!((ratio - 3.374).abs() < 0.02, "degradation ratio={ratio:.3}x");
}

#[test]
fn phase2_pnjlim_hook_clamps_overflow_and_preserves_small_steps() {
    let vt = 0.025_851_99;
    let i_s = 1e-14_f64;
    let v_crit = vt * (vt / (std::f64::consts::SQRT_2 * i_s)).ln();
    let (v_lim, limited) = pnjlim(5.0, 0.7, vt, v_crit);
    assert!(limited);
    assert!(v_lim < 1.0 && v_lim > 0.7);

    let (v_pass, lim2) = pnjlim(0.71, 0.70, vt, v_crit);
    assert!(!lim2);
    assert!((v_pass - 0.71).abs() < 1e-15);
}

#[test]
fn mna1_g5_rlc_transient_exact_and_ac_resonance_peak() {
    // Series RLC: Vs=1V step / AC=1V, R=10 Ohm, L=1 mH, C=1 uF => f0=5032.92121 Hz, Q=3.16227766.
    let r = 10.0_f64;
    let l = 1e-3_f64;
    let c = 1e-6_f64;
    let rlc = vec![
        Element::VoltageSource {
            id: "Vs".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 1.0,
            ac: Complex64::ONE,
            tran: Waveform::Dc(1.0),
        },
        r_el("R1", 1, 2, r),
        Element::simple_ind("L1", NodeId(2), NodeId(3), l),
        Element::simple_cap("C1", NodeId(3), NodeId(0), c),
    ];

    // 1) AC resonance peak at f0 = 1/(2*pi*sqrt(L*C)): |Vc(f0)| == Q and phase == -90 deg.
    let f0 = 1.0 / (2.0 * std::f64::consts::PI * (l * c).sqrt());
    let q_exact = (l / c).sqrt() / r;
    let mna_ac = compile_circuit(&rlc, AnalysisKind::Ac, GminPolicy::StrictError).unwrap();
    let ac = solve_ac_sweep(&mna_ac, &[f0], &LinearSolverConfig::default()).unwrap();
    let vc_ac = ac.points[0].node_voltage(NodeId(3));
    assert!((vc_ac.abs() - q_exact).abs() < 1e-13, "|Vc|={}", vc_ac.abs());
    assert!((vc_ac.arg_deg() + 90.0).abs() < 1e-11, "phase={}", vc_ac.arg_deg());

    // 2a) MNA-1 G5 fixed-step h=100 ns to 500 us: max |Vc(t) - Vc_exact(t)| < 1e-6 (9.36e-7) with 1 LU.
    let mna_tr = compile_circuit(&rlc, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let alpha = r / (2.0 * l);
    let w0_sq = 1.0 / (l * c);
    let wd = (w0_sq - alpha * alpha).sqrt();
    let exact_vc = |t: f64| -> f64 {
        1.0 - (-alpha * t).exp() * ((wd * t).cos() + (alpha / wd) * (wd * t).sin())
    };

    let mut cfg_fix = TransientConfig::default();
    cfg_fix.t_stop = 500e-6;
    cfg_fix.h_init = 100e-9;
    cfg_fix.h_max = 100e-9;
    cfg_fix.fixed_step = true;
    cfg_fix.use_dc_op_init = false;
    cfg_fix.be_startup_steps = 0;
    let res_fix = solve_transient(&mna_tr, &cfg_fix).unwrap();
    assert_eq!(res_fix.factor_count, 1);
    let max_err_fix = res_fix
        .samples
        .iter()
        .map(|s| (s.node_voltage(NodeId(3)) - exact_vc(s.t)).abs())
        .fold(0.0f64, f64::max);
    assert!(max_err_fix < 1e-6, "fixed 100ns RLC max_err={max_err_fix:.3e}");

    // 2b) Adaptive TR-BDF2 transient (exercising stiff-filtered LTE controller + LU caching reuse).
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 500e-6;
    cfg.h_init = 0.2e-6;
    cfg.h_max = 1e-6;
    cfg.fixed_step = false;
    cfg.use_dc_op_init = false;
    cfg.be_startup_steps = 0;
    cfg.reltol = 2e-8;
    cfg.vntol = 1e-9;
    let res = solve_transient(&mna_tr, &cfg).unwrap();
    assert!(res.factor_count < res.accepted_steps, "expected adaptive LU caching reuse");
    let max_err = res
        .samples
        .iter()
        .map(|s| (s.node_voltage(NodeId(3)) - exact_vc(s.t)).abs())
        .fold(0.0f64, f64::max);
    assert!(max_err < 1e-5, "adaptive RLC max_err={max_err:.3e}");
}

#[test]
fn mna2_ch2_l8_candidates_and_pulse_breakpoints() {
    // Verify Ch2 L8 candidates (1.5 uH vs 1.8 uH vs 2.2 uH, Q=80) match MNA-2 Table 1A.
    let freqs = logspace_hz(1.0e6, 20e6, 501).unwrap();
    let cfg = LinearSolverConfig::default();
    let cases = [
        (1.5e-6, 4.5505, 0.189, -23.66),
        (1.8e-6, 4.2955, 0.375, -13.77),
        (2.2e-6, 4.0279, 0.836, -8.77),
    ];
    for &(l_ser, exp_f0, exp_il, exp_s11) in &cases {
        let (el, p1, p2) =
            build_sdr_bpf_channel(1.2e-9, 1.5e-6, 1.2e-9, 680e-12, l_ser, 680e-12, 80.0, None);
        let res = solve_sparam2(&el, p1, p2, &freqs, &cfg).unwrap();
        assert!((res.f0_hz * 1e-6 - exp_f0).abs() < 0.01, "L8={l_ser}: f0={:.4}", res.f0_hz * 1e-6);
        assert!((res.il_f0_db - exp_il).abs() < 0.02, "L8={l_ser}: il={:.3}", res.il_f0_db);
        assert!((res.s11_f0_db - exp_s11).abs() < 0.10, "L8={l_ser}: s11={:.3}", res.s11_f0_db);
    }

    // Verify Pulse waveform breakpoint hitting + BE restart on ideal square pulse (tr=0, tf=0).
    let pulse_rc = vec![
        Element::VoltageSource {
            id: "Vp".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ZERO,
            tran: Waveform::Pulse {
                v1: 0.0,
                v2: 1.0,
                td: 10e-6,
                tr: 0.0,
                tf: 0.0,
                pw: 50e-6,
                per: 100e-6,
            },
        },
        r_el("R1", 1, 2, 1e3),
        Element::simple_cap("C1", NodeId(2), NodeId(0), 10e-9), // tau = 10 us
    ];
    let mna = compile_circuit(&pulse_rc, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut tcfg = TransientConfig::default();
    tcfg.t_stop = 80e-6;
    tcfg.h_init = 0.5e-6;
    tcfg.h_max = 2e-6;
    tcfg.fixed_step = false;
    tcfg.use_dc_op_init = true;
    tcfg.be_startup_steps = 1;
    let res = solve_transient(&mna, &tcfg).unwrap();
    // At t = 10 us (just before rising edge): V(2) == 0.
    let at_10u = res
        .samples
        .iter()
        .find(|s| (s.t - 10e-6).abs() < 1e-11)
        .expect("must hit td=10us breakpoint");
    assert!(at_10u.node_voltage(NodeId(2)).abs() < 1e-12);
    // At t = 60 us (5*tau after rising edge): 1 - exp(-5) = 0.993262.
    let at_60u = res
        .samples
        .iter()
        .find(|s| (s.t - 60e-6).abs() < 1e-11)
        .expect("must hit falling edge breakpoint at 60us");
    let exp_60u = 1.0 - (-5.0_f64).exp();
    assert!(
        (at_60u.node_voltage(NodeId(2)) - exp_60u).abs() < 2e-3,
        "at 60us got={}, expected={exp_60u}",
        at_60u.node_voltage(NodeId(2))
    );
}

// ===========================================================================
// Red-Team Audit Regression Suite (All P0, Rust-side P1, and P2 Fixes)
// ===========================================================================

#[test]
fn test_redteam_p0_01_fail_safe_external_node_accessors() {
    let net = vec![
        v_dc("V1", 1, 0, 1.0),
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 1e-6,
            esr_ohm: 10.0,
            esl_h: 0.0,
            v_init: Some(0.0),
        },
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    // NodeId(1) is external, NodeId(2) is internal ESR node, NodeId(3) is out of range (would hit branch current in old code).
    assert_eq!(mna.node_var_checked(NodeId::GND).unwrap(), None);
    assert_eq!(mna.node_var_checked(NodeId(1)).unwrap(), Some(0));
    assert!(mna.node_var_checked(NodeId(2)).is_err(), "internal ESR node must be rejected");
    assert!(mna.node_var_checked(NodeId(3)).is_err(), "branch-offset node must be rejected");
    assert!(mna.node_var_checked(NodeId(99)).is_err(), "out-of-range node must be rejected");

    let mut cfg = TransientConfig::default();
    cfg.t_stop = 2e-6;
    cfg.h_min = 1e-6;
    cfg.h_init = 1e-6;
    cfg.h_max = 1e-6;
    cfg.fixed_step = true;
    cfg.use_dc_op_init = false;
    cfg.be_startup_steps = 0;
    let tr = solve_transient(&mna, &cfg).unwrap();
    let s = &tr.samples[0];
    assert!((s.try_node_voltage(&mna, NodeId(1)).unwrap() - 1.0).abs() < 1e-12);
    assert!(s.try_node_voltage(&mna, NodeId(2)).is_err());
    assert!(s.try_node_voltage(&mna, NodeId(3)).is_err());
    assert!(s.node_voltage_checked(NodeId(3)).is_none());
    assert!(s.node_voltage(NodeId(99)).is_nan());
}

#[test]
fn test_redteam_p0_02_port_and_tian_pre_expansion_validation() {
    let cfg = LinearSolverConfig::default();
    let freqs = vec![100.0, 1000.0];
    let net_r = vec![r_el("R1", 1, 0, 10.0)];

    // Missing port node rejected for PDN
    let err_missing = solve_pdn_z11(
        &net_r,
        PortSpec { n_pos: NodeId(2), n_neg: NodeId(0), z0_ohm: 50.0 },
        &freqs,
        &cfg,
    )
    .unwrap_err();
    assert_eq!(err_missing.code(), MnaErrorCode::InvalidParam);

    // Same terminal rejected for PDN
    let err_same = solve_pdn_z11(
        &net_r,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(1), z0_ohm: 50.0 },
        &freqs,
        &cfg,
    )
    .unwrap_err();
    assert_eq!(err_same.code(), MnaErrorCode::InvalidParam);

    // Internal ESR node NodeId(2) created only after expansion must be rejected pre-expansion
    let net_esr = vec![Element::Capacitor {
        id: "C1".to_string(),
        n_pos: NodeId(1),
        n_neg: NodeId(0),
        capacitance_f: 1e-6,
        esr_ohm: 0.5,
        esl_h: 0.0,
        v_init: None,
    }];
    let err_int = solve_pdn_z11(
        &net_esr,
        PortSpec { n_pos: NodeId(2), n_neg: NodeId(0), z0_ohm: 50.0 },
        &freqs,
        &cfg,
    )
    .unwrap_err();
    assert_eq!(err_int.code(), MnaErrorCode::InvalidParam);

    // Valid port succeeds with exact 10 Ohm
    let ok = solve_pdn_z11(
        &net_r,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 50.0 },
        &freqs,
        &cfg,
    )
    .unwrap();
    assert!((ok.z_max_ohm - 10.0).abs() < 1e-12);

    // SPARAM2 & TIAN_AC also reject unknown / internal nodes
    let err_sp = solve_sparam2(
        &net_r,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 50.0 },
        PortSpec { n_pos: NodeId(9), n_neg: NodeId(0), z0_ohm: 50.0 },
        &freqs,
        &cfg,
    )
    .unwrap_err();
    assert_eq!(err_sp.code(), MnaErrorCode::InvalidParam);

    let err_tian = solve_tian_ac(&net_r, NodeId(1), NodeId(9), &freqs, &cfg).unwrap_err();
    assert_eq!(err_tian.code(), MnaErrorCode::InvalidParam);
}

#[test]
fn test_redteam_p0_03_uic_no_zero_fallback_and_cutset_inductor() {
    // Unspecified i_init on cutset inductor solves KCL-consistent i_L = 1 A while preserving V1 = 5 V!
    let net_auto = vec![
        v_dc("V1", 1, 0, 5.0),
        r_el("R1", 1, 0, 100.0),
        Element::CurrentSource {
            id: "I1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(2),
            dc: 1.0,
            ac: Complex64::ZERO,
            tran: Waveform::Dc(1.0),
        },
        Element::simple_ind("L1", NodeId(2), NodeId(0), 1e-3),
    ];
    let mna_auto = compile_circuit(&net_auto, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut tcfg = TransientConfig::default();
    tcfg.t_stop = 2e-6;
    tcfg.h_min = 1e-6;
    tcfg.h_init = 1e-6;
    tcfg.h_max = 1e-6;
    tcfg.fixed_step = true;
    tcfg.use_dc_op_init = false;
    tcfg.be_startup_steps = 0;
    let res = solve_transient(&mna_auto, &tcfg).unwrap();
    for s in &res.samples {
        let vv = s.try_node_voltage(&mna_auto, NodeId(1)).unwrap();
        let va = s.try_node_voltage(&mna_auto, NodeId(2)).unwrap();
        let il = s.branch_current(&mna_auto, "L1").unwrap();
        assert!((vv - 5.0).abs() < 1e-12, "t={} V1 rail corrupted: {vv}", s.t);
        assert!(va.abs() < 1e-12, "t={} inductor node spiked: {va}", s.t);
        assert!((il - 1.0).abs() < 1e-12, "t={} i_L1={il}", s.t);
    }

    // Explicit conflicting i_init = Some(0.0) MUST be rejected with witness, never return all-zeros!
    let net_conflict = vec![
        v_dc("V1", 1, 0, 5.0),
        r_el("R1", 1, 0, 100.0),
        Element::CurrentSource {
            id: "I1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(2),
            dc: 1.0,
            ac: Complex64::ZERO,
            tran: Waveform::Dc(1.0),
        },
        Element::Inductor {
            id: "L1".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            inductance_h: 1e-3,
            dcr_ohm: 0.0,
            c_par_f: 0.0,
            q_factor: 0.0,
            i_init: Some(0.0),
        },
    ];
    let mna_conf =
        compile_circuit(&net_conflict, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let err = solve_transient(&mna_conf, &tcfg).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::InconsistentInitialCondition);
    assert!(err.witness_branches().iter().any(|b| b == "L1"));
}

#[test]
fn test_redteam_p0_04_transient_stats_no_fake_steady_state() {
    let net = vec![
        Element::CurrentSource {
            id: "I1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(1),
            dc: 1.0,
            ac: Complex64::ZERO,
            tran: Waveform::Dc(1.0),
        },
        Element::simple_cap("C1", NodeId(1), NodeId(0), 1e-6),
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut tcfg = TransientConfig::default();
    tcfg.t_stop = 2e-6;
    tcfg.h_min = 1e-6;
    tcfg.h_init = 1e-6;
    tcfg.h_max = 1e-6;
    tcfg.fixed_step = true;
    tcfg.use_dc_op_init = false;
    tcfg.be_startup_steps = 0;
    let res = solve_transient(&mna, &tcfg).unwrap();
    assert_eq!(res.samples.len(), 3);
    assert!((res.samples[2].try_node_voltage(&mna, NodeId(1)).unwrap() - 2.0).abs() < 1e-12);

    let st = compute_transient_probe_stats_checked(
        &mna,
        "x",
        &res.samples,
        NodeId(1),
        None,
        TargetSource::Unavailable,
        Some("DC mixed C/I cutset".to_string()),
    )
    .unwrap();
    assert!(!st.target_valid);
    assert_eq!(st.target_source, TargetSource::Unavailable);
    assert!((st.v_end - 2.0).abs() < 1e-12);
    assert!(st.v_final.is_nan());
    assert!(st.overshoot_pct.is_nan());
    assert!(st.t_settle_12b_s.is_none());
    assert!(st.t_settle_16b_s.is_none());
}

#[test]
fn test_redteam_p1_01_unloaded_negative_feedback_follower_and_singular_control() {
    let follower = vec![
        v_dc("Vin", 1, 0, 1.0),
        Element::Vcvs {
            id: "E1".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(2),
            gain: 1e5,
        },
    ];
    let mna = compile_circuit(&follower, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let dc = solve_dc(&mna, &LinearSolverConfig::default()).unwrap();
    let v_out = dc.try_node_voltage(&mna, NodeId(2)).unwrap();
    assert!((v_out - 100_000.0 / 100_001.0).abs() < 1e-12, "v_out={v_out}");

    // Singular v = v control MUST still be rejected as FloatIsland
    let singular = vec![
        v_dc("Vin", 1, 0, 1.0),
        Element::Vcvs {
            id: "Esing".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(2),
            ctrl_neg: NodeId(0),
            gain: 1.0,
        },
    ];
    let err = compile_circuit(&singular, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::FloatIsland);
}

#[test]
fn test_redteam_p1_02_self_controlled_vccs_conductance() {
    let net_i = vec![
        Element::CurrentSource {
            id: "I1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(1),
            dc: 1.0,
            ac: Complex64::ONE,
            tran: Waveform::Dc(1.0),
        },
        Element::Vccs {
            id: "G1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gm_s: 0.1,
        },
    ];
    let mna_dc = compile_circuit(&net_i, AnalysisKind::Dc, GminPolicy::StrictError).unwrap();
    let dc = solve_dc(&mna_dc, &LinearSolverConfig::default()).unwrap();
    assert!((dc.try_node_voltage(&mna_dc, NodeId(1)).unwrap() - 10.0).abs() < 1e-12);

    // Parallel with 1 mH inductor must NOT falsely trigger LI_CUTSET_INDEX2
    let mut net_li = net_i;
    net_li.push(Element::simple_ind("L1", NodeId(1), NodeId(0), 1e-3));
    let mna_ac = compile_circuit(&net_li, AnalysisKind::Ac, GminPolicy::StrictError).unwrap();
    let ac = solve_ac_sweep(&mna_ac, &[1e3], &LinearSolverConfig::default()).unwrap();
    assert!(ac.points[0].try_node_voltage(&mna_ac, NodeId(1)).unwrap().is_finite());
}

#[test]
fn test_redteam_p1_03_dc_mixed_ci_cutset_kcl_incompatibility() {
    // 1 A || 1 uF in DC: KCL is 0 = 1 -> topology-level CurrentCutset with C & I witnesses (not ZeroPivot).
    let net_incompat = vec![
        Element::CurrentSource {
            id: "I1".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(1),
            dc: 1.0,
            ac: Complex64::ZERO,
            tran: Waveform::Dc(1.0),
        },
        Element::simple_cap("C1", NodeId(1), NodeId(0), 1e-6),
    ];
    let err = compile_circuit(&net_incompat, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::CurrentCutset);
    assert!(err.witness_branches().iter().any(|b| b == "I1"));
    assert!(err.witness_branches().iter().any(|b| b == "C1"));

    // 0 A || 1 uF in DC: KCL 0 = 0, underdetermined DC potential -> CapacitorCutset with C & I witnesses.
    let net_underdet = vec![
        Element::CurrentSource {
            id: "I0".to_string(),
            n_pos: NodeId(0),
            n_neg: NodeId(1),
            dc: 0.0,
            ac: Complex64::ZERO,
            tran: Waveform::Dc(0.0),
        },
        Element::simple_cap("C1", NodeId(1), NodeId(0), 1e-6),
    ];
    let err0 = compile_circuit(&net_underdet, AnalysisKind::Dc, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err0.code(), MnaErrorCode::CapacitorCutset);
}

#[test]
fn test_redteam_p1_04_ideal_wire_unified_with_zero_v_source_in_cv_loop() {
    for use_wire in [false, true] {
        let mut net = vec![
            Element::simple_cap("C1", NodeId(1), NodeId(0), 1e-6),
            r_el("Rload", 2, 0, 1e3),
            Element::Cccs {
                id: "F1".to_string(),
                n_pos: NodeId(2),
                n_neg: NodeId(0),
                ctrl_elem_id: "Sense".to_string(),
                gain: 2.0,
            },
        ];
        if use_wire {
            net.push(Element::IdealWire {
                id: "Sense".to_string(),
                n_pos: NodeId(1),
                n_neg: NodeId(0),
            });
        } else {
            net.push(v_dc("Sense", 1, 0, 0.0));
        }
        // Both BoardLinear and StrictIndex1 must reject sensing inside a C-V loop with CtrlDepUnsupported!
        let err_bl = compile_circuit_with_mode(
            &net,
            AnalysisKind::Ac,
            GminPolicy::StrictError,
            TopologyCheckMode::BoardLinear,
        )
        .unwrap_err();
        assert_eq!(err_bl.code(), MnaErrorCode::CtrlDepUnsupported, "use_wire={use_wire}");

        let err_strict = compile_circuit_with_mode(
            &net,
            AnalysisKind::Ac,
            GminPolicy::StrictError,
            TopologyCheckMode::StrictIndex1,
        )
        .unwrap_err();
        match err_strict {
            MnaError::Topology { all_errors, .. } => {
                assert!(
                    all_errors.iter().any(|e| e.code == MnaErrorCode::CapacitorVoltageLoop),
                    "StrictIndex1 must report CapacitorVoltageLoop (use_wire={use_wire})"
                );
                assert!(
                    all_errors.iter().any(|e| e.code == MnaErrorCode::CtrlDepUnsupported),
                    "StrictIndex1 must report CtrlDepUnsupported (use_wire={use_wire})"
                );
            }
            other => panic!("expected Topology error, got {other:?}"),
        }

        // Outside C-V loop (resistive branch): BoardLinear allows with warning, StrictIndex1 rejects!
        let mut net_res = vec![
            v_dc("Vin", 1, 0, 1.0),
            r_el("R1", 1, 2, 100.0),
            r_el("Rload", 3, 0, 1e3),
            Element::Cccs {
                id: "F1".to_string(),
                n_pos: NodeId(3),
                n_neg: NodeId(0),
                ctrl_elem_id: "Sense".to_string(),
                gain: 2.0,
            },
        ];
        if use_wire {
            net_res.push(Element::IdealWire {
                id: "Sense".to_string(),
                n_pos: NodeId(2),
                n_neg: NodeId(0),
            });
        } else {
            net_res.push(v_dc("Sense", 2, 0, 0.0));
        }
        let ok_bl = compile_circuit_with_mode(
            &net_res,
            AnalysisKind::Dc,
            GminPolicy::StrictError,
            TopologyCheckMode::BoardLinear,
        )
        .unwrap();
        assert!(ok_bl
            .warnings
            .iter()
            .any(|w| matches!(w, TopologyWarning::ControlledSourceSensesVsCurrent { .. })));
        let err_st = compile_circuit_with_mode(
            &net_res,
            AnalysisKind::Dc,
            GminPolicy::StrictError,
            TopologyCheckMode::StrictIndex1,
        )
        .unwrap_err();
        assert_eq!(err_st.code(), MnaErrorCode::CtrlDepUnsupported);
    }
}

#[test]
fn test_redteam_p1_05_duplicate_ids_parasitic_namespace_and_duplicate_k() {
    // Duplicate ID across different element types rejected
    let dup_id = vec![r_el("X1", 1, 0, 100.0), v_dc("X1", 1, 0, 1.0)];
    assert_eq!(
        compile_circuit(&dup_id, AnalysisKind::Dc, GminPolicy::StrictError)
            .unwrap_err()
            .code(),
        MnaErrorCode::InvalidParam
    );

    // User element literally named "C1__esr" + C1 with ESR must NOT collide
    let no_collide = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("C1__esr", 1, 0, 100.0),
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 1e-6,
            esr_ohm: 0.5,
            esl_h: 0.0,
            v_init: None,
        },
    ];
    assert!(compile_circuit(&no_collide, AnalysisKind::Ac, GminPolicy::StrictError).is_ok());

    // Duplicate unordered K pair (L1,L2) & (L2,L1) rejected with conflict witnesses
    let dup_k = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("R1", 1, 2, 10.0),
        Element::simple_ind("L1", NodeId(2), NodeId(0), 10e-6),
        Element::simple_ind("L2", NodeId(3), NodeId(0), 10e-6),
        r_el("R2", 3, 0, 50.0),
        Element::MutualInductance {
            id: "K1".to_string(),
            l1_id: "L1".to_string(),
            l2_id: "L2".to_string(),
            coupling_k: 0.4,
        },
        Element::MutualInductance {
            id: "K2".to_string(),
            l1_id: "L2".to_string(),
            l2_id: "L1".to_string(),
            coupling_k: 0.4,
        },
    ];
    let err_k = compile_circuit(&dup_k, AnalysisKind::Ac, GminPolicy::StrictError).unwrap_err();
    assert_eq!(err_k.code(), MnaErrorCode::InvalidMutualCoupling);
    assert!(err_k.witness_branches().iter().any(|b| b == "K1"));
    assert!(err_k.witness_branches().iter().any(|b| b == "K2"));
}

#[test]
fn test_redteam_p1_06_uic_cap_order_independence_and_conflict() {
    let mut tcfg = TransientConfig::default();
    tcfg.t_stop = 2e-6;
    tcfg.h_min = 1e-6;
    tcfg.h_init = 1e-6;
    tcfg.h_max = 1e-6;
    tcfg.fixed_step = true;
    tcfg.use_dc_op_init = false;
    tcfg.be_startup_steps = 0;

    let cap_none = Element::simple_cap("C1", NodeId(1), NodeId(0), 1e-6);
    let cap_1v = Element::Capacitor {
        id: "C2".to_string(),
        n_pos: NodeId(1),
        n_neg: NodeId(0),
        capacitance_f: 1e-6,
        esr_ohm: 0.0,
        esl_h: 0.0,
        v_init: Some(1.0),
    };
    let net_ab = vec![r_el("R1", 1, 0, 1e3), cap_none.clone(), cap_1v.clone()];
    let net_ba = vec![r_el("R1", 1, 0, 1e3), cap_1v, cap_none];
    let mna_ab = compile_circuit(&net_ab, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mna_ba = compile_circuit(&net_ba, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let r_ab = solve_transient(&mna_ab, &tcfg).unwrap();
    let r_ba = solve_transient(&mna_ba, &tcfg).unwrap();
    assert!((r_ab.samples[0].try_node_voltage(&mna_ab, NodeId(1)).unwrap() - 1.0).abs() < 1e-12);
    assert!((r_ba.samples[0].try_node_voltage(&mna_ba, NodeId(1)).unwrap() - 1.0).abs() < 1e-12);

    // Conflicting explicit capacitor v_init (1 V vs 2 V) MUST reject with witness
    let net_conflict = vec![
        r_el("R1", 1, 0, 1e3),
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 1e-6,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(1.0),
        },
        Element::Capacitor {
            id: "C2".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 1e-6,
            esr_ohm: 0.0,
            esl_h: 0.0,
            v_init: Some(2.0),
        },
    ];
    let mna_c = compile_circuit(&net_conflict, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let err = solve_transient(&mna_c, &tcfg).unwrap_err();
    assert_eq!(err.code(), MnaErrorCode::InconsistentInitialCondition);
    assert!(err.witness_branches().iter().any(|b| b == "C1"));
    assert!(err.witness_branches().iter().any(|b| b == "C2"));
}

#[test]
fn test_redteam_p1_07_picosecond_pulse_and_10fs_transient() {
    // 9.5..9.7 ps 1 V pulse into 1 Ohm, 0.1 pF (tau = 0.1 ps), t_stop = 10 ps
    let net = vec![
        Element::VoltageSource {
            id: "Vp".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ZERO,
            tran: Waveform::Pulse {
                v1: 0.0,
                v2: 1.0,
                td: 9.5e-12,
                tr: 0.0,
                tf: 0.0,
                pw: 0.2e-12,
                per: 0.0,
            },
        },
        r_el("R1", 1, 2, 1.0),
        Element::simple_cap("C1", NodeId(2), NodeId(0), 0.1e-12),
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 10e-12;
    cfg.h_min = 1e-16;
    cfg.h_init = 0.1e-12;
    cfg.h_max = 0.1e-12;
    cfg.fixed_step = false;
    cfg.reltol = 1e-4;
    cfg.vntol = 1e-7;
    cfg.use_dc_op_init = true;
    cfg.be_startup_steps = 1;
    let res = solve_transient(&mna, &cfg).unwrap();
    let peak = res
        .samples
        .iter()
        .map(|s| s.try_node_voltage(&mna, NodeId(2)).unwrap())
        .fold(0.0f64, f64::max);
    let analytic = 1.0 - (-2.0_f64).exp(); // 0.8646647
    assert!(
        (peak - analytic).abs() < 0.02,
        "ps pulse peak={peak:.6}, analytic={analytic:.6}"
    );

    // 10 fs simulation must actually step cleanly all the way to 10 fs (not stop at t=0!)
    let simple = vec![v_dc("V1", 1, 0, 1.0), r_el("R1", 1, 0, 10.0)];
    let mna_fs = compile_circuit(&simple, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg_fs = TransientConfig::default();
    cfg_fs.t_stop = 10e-15;
    cfg_fs.h_min = 1e-15;
    cfg_fs.h_init = 1e-15;
    cfg_fs.h_max = 1e-15;
    cfg_fs.fixed_step = true;
    cfg_fs.use_dc_op_init = false;
    cfg_fs.be_startup_steps = 0;
    let res_fs = solve_transient(&mna_fs, &cfg_fs).unwrap();
    assert_eq!(res_fs.samples.len(), 11);
    assert!((res_fs.samples.last().unwrap().t - 10e-15).abs() < 1e-28);
}

#[test]
fn test_redteam_p1_08_pulse_multi_cycle_exact_left_right_limits() {
    let wf = Waveform::Pulse {
        v1: 0.0,
        v2: 1.0,
        td: 0.0,
        tr: 0.0,
        tf: 0.0,
        pw: 0.02,
        per: 0.1,
    };
    let mut bps = Vec::new();
    wf.collect_breakpoints(1.5, &mut bps).unwrap();
    // 15 cycles * 2 edges = 30 breakpoints (t=0..1.42 plus t=1.5 rising edge)
    assert!(bps.len() >= 30, "bps.len()={}", bps.len());
    for k in 0..15u64 {
        let t_rise = (k as f64) * 0.1;
        let t_fall = t_rise + 0.02;
        assert_eq!(wf.eval(t_rise, true), 0.0, "cycle {k} rise left");
        assert_eq!(wf.eval(t_rise, false), 1.0, "cycle {k} rise right");
        assert_eq!(wf.eval(t_fall, true), 1.0, "cycle {k} fall left");
        assert_eq!(wf.eval(t_fall, false), 0.0, "cycle {k} fall right");
    }
}

#[test]
fn test_redteam_p1_09_adaptive_h_min_rejects_out_of_tol_step() {
    let net = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("R1", 1, 2, 1.0),
        Element::simple_cap("C1", NodeId(2), NodeId(0), 1.0),
    ];
    let mna = compile_circuit(&net, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut cfg = TransientConfig::default();
    cfg.t_stop = 1.0;
    cfg.h_min = 1.0;
    cfg.h_init = 1.0;
    cfg.h_max = 1.0;
    cfg.fixed_step = false;
    cfg.use_dc_op_init = false;
    cfg.be_startup_steps = 0;
    cfg.reltol = 1e-12;
    cfg.vntol = 1e-12;
    let err = solve_transient(&mna, &cfg).unwrap_err();
    match err {
        MnaError::StepTooSmall { t, h, eta, .. } => {
            assert_eq!(t, 0.0);
            assert!((h - 1.0).abs() < 1e-12);
            assert!(eta > 1e6, "eta={eta}");
        }
        other => panic!("expected StepTooSmall, got {other:?}"),
    }
}

#[test]
fn test_redteam_p1_10_skeel_gate_and_pivoting_recovery() {
    let mat = DenseMatrix::from_row_major(2, vec![1.0, 3.0, 1.0, 0.0]).unwrap();
    let rhs = vec![1.0, 1e-33];

    // Under Auto: detects Skeel stagnation on partial pivoting, pivots with DenseComplete, recovers exact x0 = 1e-33!
    let cfg_auto = LinearSolverConfig::default();
    let fac_auto = LinearFactor::factor_dense(&mat, &cfg_auto).unwrap();
    let (x_auto, diag_auto) = fac_auto.solve(&rhs, &cfg_auto).unwrap();
    assert!(
        (x_auto[0] - 1e-33).abs() <= 1e-45,
        "x_auto[0]={:.6e}",
        x_auto[0]
    );
    assert!(diag_auto.skeel_bwd_err < 1e-14, "skeel={:.3e}", diag_auto.skeel_bwd_err);
    assert_eq!(diag_auto.backend_used, SolverBackend::DenseComplete);

    // Under forced DensePartial (no auto pivot upgrade): strictly rejects with ResidualTooLarge (Skeel ~ 1.0)!
    let mut cfg_pp = LinearSolverConfig::default();
    cfg_pp.backend = SolverBackend::DensePartial;
    let fac_pp = LinearFactor::factor_dense(&mat, &cfg_pp).unwrap();
    let err_pp = fac_pp.solve(&rhs, &cfg_pp).unwrap_err();
    assert_eq!(err_pp.code(), MnaErrorCode::ResidualTooLarge);
}

#[test]
fn test_redteam_p1_11_and_12_tian_singular_denom_and_endpoint_0db() {
    let cfg = LinearSolverConfig::default();

    // P1-11: Singular Tian Eq.30 denominator -> must error with frequency, never return NaN TPT
    let sing = vec![
        r_el("Ra", 1, 0, 1.0),
        r_el("Rb", 2, 0, 1.0),
        Element::Vccs {
            id: "Ga".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gm_s: -2.0,
        },
        Element::Vccs {
            id: "Gb".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(2),
            ctrl_neg: NodeId(0),
            gm_s: 1.0,
        },
    ];
    let err = solve_tian_ac(&sing, NodeId(1), NodeId(2), &[100.0], &cfg).unwrap_err();
    let msg = err.to_string();
    assert!(msg.contains("1.000000e2"), "error should mention frequency: {msg}");

    // P1-12: Exact 0 dB hit at right endpoint f = 1.0 Hz -> f_0db = 1.0 Hz, PM = 135 deg
    let ep_net = vec![
        r_el("Ra", 1, 0, 1.0),
        r_el("Rb", 2, 0, 1.0),
        Element::simple_cap("Cb", NodeId(2), NodeId(0), 1.0 / std::f64::consts::PI),
        Element::Vccs {
            id: "Gm".to_string(),
            n_pos: NodeId(2),
            n_neg: NodeId(0),
            ctrl_pos: NodeId(1),
            ctrl_neg: NodeId(0),
            gm_s: 2.0 * std::f64::consts::SQRT_2,
        },
    ];
    let res = solve_tian_ac(&ep_net, NodeId(1), NodeId(2), &[0.1, 1.0], &cfg).unwrap();
    assert!((res.f_0db_hz - 1.0).abs() < 1e-6, "f_0db={}", res.f_0db_hz);
    assert!((res.pm_deg - 135.0).abs() < 1e-4, "pm_deg={}", res.pm_deg);
}

#[test]
fn test_redteam_p1_13_pdn_nonuniform_refinement_and_monotonic_acceptance() {
    let cfg = LinearSolverConfig::default();

    // Dual-cap PDN on coarse [3, 12, 48] MHz: ANTI peak must NEVER degrade below grid value 0.2212 Ohm
    let pdn_2cap = vec![
        Element::Capacitor {
            id: "C1".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 10e-6,
            esr_ohm: 5e-3,
            esl_h: 1e-9,
            v_init: None,
        },
        Element::Capacitor {
            id: "C2".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            capacitance_f: 100e-9,
            esr_ohm: 20e-3,
            esl_h: 0.5e-9,
            v_init: None,
        },
    ];
    let r1 = solve_pdn_z11(
        &pdn_2cap,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 50.0 },
        &[3e6, 12e6, 48e6],
        &cfg,
    )
    .unwrap();
    assert_eq!(r1.anti_peaks.len(), 1);
    assert!(
        r1.anti_peaks[0].1 >= r1.points[1].z11.abs() - 1e-12,
        "anti peak degraded: {:?} vs grid {}",
        r1.anti_peaks[0],
        r1.points[1].z11.abs()
    );

    // Non-uniform [10, 5000, 5100] Hz on series 0.01 Ohm + 1 mH + 1 uF: SRF must stay in [10, 5100] Hz!
    let rlc = vec![
        r_el("R1", 1, 2, 0.01),
        Element::simple_ind("L1", NodeId(2), NodeId(3), 1e-3),
        Element::simple_cap("C1", NodeId(3), NodeId(0), 1e-6),
    ];
    let r2 = solve_pdn_z11(
        &rlc,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 50.0 },
        &[10.0, 5000.0, 5100.0],
        &cfg,
    )
    .unwrap();
    assert_eq!(r2.srf_valleys.len(), 1);
    let (f_srf, z_srf) = r2.srf_valleys[0];
    assert!(f_srf >= 10.0 && f_srf <= 5100.0, "SRF escaped bracket: {f_srf}");
    assert!(z_srf <= r2.points[1].z11.abs() + 1e-12);
}

#[test]
fn test_redteam_p1_14_sparam2_no_crossing_and_insufficient_ripple() {
    let cfg = LinearSolverConfig::default();
    let r_ser = vec![r_el("Rser", 1, 2, 25.0)];
    let p1 = PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 25.0 };
    let p2 = PortSpec { n_pos: NodeId(2), n_neg: NodeId(0), z0_ohm: 100.0 };
    let res = solve_sparam2(&r_ser, p1, p2, &[1e3, 10e3, 100e3], &cfg).unwrap();
    assert!(!res.has_f_lo && !res.has_f_hi);
    assert!(res.f_lo_hz.is_nan());
    assert!(res.f_hi_hz.is_nan());
    assert!(res.f0_hz.is_nan());
    assert!(res.bw_3db_hz.is_nan());
    assert!(res.ripple_db.is_nan());
    assert!((res.points[0].s21.db20() - 20.0 * (2.0_f64 / 3.0).log10()).abs() < 1e-6);
}

#[test]
fn test_redteam_p2_numeric_and_api_hardening() {
    let cfg = LinearSolverConfig::default();

    // P2-01: k = 0.9999999999995 accepted; two 1e-200 H inductors with k=0.5 accepted
    let tiny_l = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("R1", 1, 2, 10.0),
        Element::simple_ind("L1", NodeId(2), NodeId(0), 1e-200),
        Element::simple_ind("L2", NodeId(3), NodeId(0), 1e-200),
        r_el("R2", 3, 0, 10.0),
        Element::MutualInductance {
            id: "K1".to_string(),
            l1_id: "L1".to_string(),
            l2_id: "L2".to_string(),
            coupling_k: 0.5,
        },
    ];
    assert!(compile_circuit(&tiny_l, AnalysisKind::Ac, GminPolicy::StrictError).is_ok());
    let hi_k = vec![
        v_dc("V1", 1, 0, 1.0),
        r_el("R1", 1, 2, 10.0),
        Element::simple_ind("L1", NodeId(2), NodeId(0), 10e-6),
        Element::simple_ind("L2", NodeId(3), NodeId(0), 10e-6),
        r_el("R2", 3, 0, 10.0),
        Element::MutualInductance {
            id: "K1".to_string(),
            l1_id: "L1".to_string(),
            l2_id: "L2".to_string(),
            coupling_k: 0.9999999999995,
        },
    ];
    assert!(compile_circuit(&hi_k, AnalysisKind::Ac, GminPolicy::StrictError).is_ok());

    // P2-02: diag(1e-310, 1) * x = [1e-310, 1] -> exact [1, 1] without Ruiz overflow
    let m_sub = DenseMatrix::from_row_major(2, vec![1e-310, 0.0, 0.0, 1.0]).unwrap();
    let f_sub = LinearFactor::factor_dense(&m_sub, &cfg).unwrap();
    let (x_sub, _) = f_sub.solve(&[1e-310, 1.0], &cfg).unwrap();
    assert!((x_sub[0] - 1.0).abs() < 1e-12 && (x_sub[1] - 1.0).abs() < 1e-12);

    // P2-03: A=[[4,-4],[0,1]], b=[0, 5e307] -> valid finite residual/Skeel (not NaN)
    let m_big = DenseMatrix::from_row_major(2, vec![4.0, -4.0, 0.0, 1.0]).unwrap();
    let f_big = LinearFactor::factor_dense(&m_big, &cfg).unwrap();
    let (x_big, d_big) = f_big.solve(&[0.0, 5e307], &cfg).unwrap();
    assert!((x_big[0] - 5e307).abs() <= 1e295);
    assert!(d_big.residual_inf.is_finite() && d_big.residual_inf < 1e-14);
    assert!(d_big.skeel_bwd_err.is_finite() && d_big.skeel_bwd_err < 1e-14);

    // P2-04: diag(1e-12, 1e12) cond_estimate_inf reflects original ~1e24 scaling
    let m_cond = DenseMatrix::from_row_major(2, vec![1e-12, 0.0, 0.0, 1e12]).unwrap();
    let f_cond = LinearFactor::factor_dense(&m_cond, &cfg).unwrap();
    let (_, d_cond) = f_cond.solve(&[1e-12, 1e12], &cfg).unwrap();
    assert!(d_cond.cond_estimate_inf > 1e23, "cond={:.3e}", d_cond.cond_estimate_inf);

    // P2-05: COO/CSC/Dense constructors reject out-of-bounds and shape mismatch
    assert!(CscMatrix::from_triplets(1, &[(0, 0, 1.0), (1, 0, 2.0)]).is_err());
    assert!(CscMatrix::from_parts(1, vec![0, 1], vec![1], vec![1.0]).is_err());
    assert!(DenseMatrix::<f64>::from_row_major(2, vec![1.0, 2.0]).is_err());

    // P2-06: LinDaeSystem exact k.to_bits() cache key prevents collision at h=1e14 vs 2e14
    let mut sys = LinDaeSystem::from_triplets(1, vec![], vec![(0, 0, 1.0)]).unwrap();
    let (x1, _) = trbdf2_trial(&mut sys, &[0.0], [&[1.0], &[1.0], &[1.0]], 1e14, true, &cfg).unwrap();
    let (x2, _) = trbdf2_trial(&mut sys, &[0.0], [&[1.0], &[1.0], &[1.0]], 2e14, true, &cfg).unwrap();
    assert!((x1[0] - 1e14).abs() < 1.0 && (x2[0] - 2e14).abs() < 1.0);
    assert_eq!(sys.factor_count, 2);

    // P2-07: h_min > h_init rejected cleanly instead of panicking in clamp
    let net_r = vec![v_dc("V1", 1, 0, 1.0), r_el("R1", 1, 0, 10.0)];
    let mna_r = compile_circuit(&net_r, AnalysisKind::Transient, GminPolicy::StrictError).unwrap();
    let mut bad_tcfg = TransientConfig::default();
    bad_tcfg.h_min = 2.0;
    bad_tcfg.h_init = 1.0;
    bad_tcfg.h_max = 1.0;
    bad_tcfg.t_stop = 1.0;
    assert_eq!(
        solve_transient(&mna_r, &bad_tcfg).unwrap_err().code(),
        MnaErrorCode::InvalidParam
    );

    // P2-08: Pulse breakpoint budget error & empty PWL rejection & short ramp linear interpolation
    let huge_pulse = Waveform::Pulse {
        v1: 0.0,
        v2: 1.0,
        td: 0.0,
        tr: 0.0,
        tf: 0.0,
        pw: 0.02,
        per: 0.1,
    };
    let mut bps = Vec::new();
    assert!(huge_pulse.collect_breakpoints(50_000.0, &mut bps).is_err());
    let empty_pwl_net = vec![
        Element::VoltageSource {
            id: "Vp".to_string(),
            n_pos: NodeId(1),
            n_neg: NodeId(0),
            dc: 0.0,
            ac: Complex64::ZERO,
            tran: Waveform::Pwl(vec![]),
        },
        r_el("R1", 1, 0, 10.0),
    ];
    assert_eq!(
        compile_circuit(&empty_pwl_net, AnalysisKind::Transient, GminPolicy::StrictError)
            .unwrap_err()
            .code(),
        MnaErrorCode::InvalidParam
    );
    let short_ramp = Waveform::Pwl(vec![(0.0, 0.0), (1e-19, 1.0)]);
    assert!((short_ramp.eval(0.5e-19, false) - 0.5).abs() < 1e-12);

    // P2-09: RF freq validation & logspace overflow-safe interpolation
    let r_pdn = vec![r_el("R1", 1, 0, 10.0)];
    assert!(solve_pdn_z11(
        &r_pdn,
        PortSpec { n_pos: NodeId(1), n_neg: NodeId(0), z0_ohm: 50.0 },
        &[-1.0, f64::NAN],
        &cfg,
    )
    .is_err());
    let wide_f = logspace_hz(1e-250, 1e250, 3).unwrap();
    assert!((wide_f[1] - 1.0).abs() < 1e-12);

    // P2-14: Smith complex division overflow-safe at 1e308 + j1e308
    let huge_z = Complex64::new(1e308, 1e308);
    let q = huge_z / huge_z;
    assert!((q.re - 1.0).abs() < 1e-14 && q.im.abs() < 1e-14);

    // P2-15: Dense & transient memory budget guards return MemoryBudgetExceeded cleanly
    assert_eq!(
        DenseMatrix::<f64>::try_zeros(10_000).unwrap_err().code(),
        MnaErrorCode::MemoryBudgetExceeded
    );
    let mut mem_tcfg = TransientConfig::default();
    mem_tcfg.t_stop = 1e-3;
    mem_tcfg.h_min = 1e-6;
    mem_tcfg.h_init = 1e-6;
    mem_tcfg.h_max = 1e-6;
    mem_tcfg.fixed_step = true;
    mem_tcfg.max_memory_bytes = 64;
    assert_eq!(
        solve_transient(&mna_r, &mem_tcfg).unwrap_err().code(),
        MnaErrorCode::MemoryBudgetExceeded
    );
}
