#![forbid(unsafe_code)]

//! Zero-dependency stdin/stdout batch & persistent `--serve` worker CLI for `eda-core`.
//!
//! Supports:
//! 1. Legacy & persistent `PROBLEM ... END` (compact peripheral solver)
//! 2. `PING` -> `PONG\nEND` (health check)
//! 3. `ROUTE3D ... END` (local 2 mil 3D voxel multi-layer materialized router)
//! 4. `QUIT` (clean shutdown)

use eda_core::bus_plan::{
    diagnose_bus_window, plan_bus_layers_and_vias, AxisQ30, BusFrameSpec, BusLane, BusPlanLane,
    BusPlanRequest, CrossingWindowNm, LayerTransitionRule,
};
use eda_core::clearance::{audit_clearance, AuditFixed, AuditPart, ClearanceRequest};
use eda_core::gnn::{
    GnnInferRequest, GnnPairInput, SubcircuitGnnEngine, NODE_FEAT_DIM, PAIR_FEAT_DIM,
};
use eda_core::length_match::{
    tune_bus_delay_group, tune_diff_pair_span, tune_single_span, BusDelayTuneRequest,
    BusLaneTuneKind, BusTuneLaneSpec, CavitySplitMode, DiffTuneRequest, FixedCopperRun,
    FixedViaTransition, JlcpcbStackupPreset, LayerPropagationKind, LayerStackupTiming,
    LayerTimingEntry, SharedCavityRegion, SingleTuneRequest, TargetDelaySpec, TuningZone,
    ViaDelayModel,
};
use eda_core::mna_spice::rf_analog::logspace_hz;
use eda_core::mna_spice::{
    compile_circuit, compute_transient_probe_stats_checked, solve_dc, solve_pdn_z11, solve_sparam2,
    solve_tian_ac, solve_transient, AnalysisKind, Complex64, Element, GminPolicy,
    LinearSolverConfig, NodeId, PortSpec, ScopeEvidence, TargetSource, TopologyWarning,
    TransientConfig, TransientMethod, Waveform,
};
use eda_core::pcb_legalize::{
    project_pcb_layout, BoardV2, FixedObstacleV2, LegalizeRequest, LegalizeStatus, LocalPad, PartV2,
};
use eda_core::relaxed::{solve_relaxed, ExitPin, RelaxedPart, RelaxedRequest, Side};
use eda_core::router3d::{
    bus_plan_default_route_hints, route_3d_materialized, CoarseMapSpec, Obstacle3D, Pad3D,
    Route3DRequest, RouteConnection, RouteHint3D, SegmentObstacle3D,
};
use eda_core::si_pi_audit::{
    audit_crystal_guard, audit_decoupling_loop, audit_diff_pair, audit_missing_components,
    audit_reference_return_path, audit_thermal_pad_vias, AuditFinding, CrystalGuardSpec,
    DecouplingLoopSpec, DemandSlot, DiffPairAuditSpec, DiffSegment, DiffVia,
    ForeignCopperSegment, InstalledPassive, Point3Nm, ReferenceReturnSpec, SignalViaTransition,
    ThermalPadAuditSpec, ThermalViaCandidate, TraceSeg2D, Verdict,
};
use eda_core::voxel3d::CoarsePartBox;
use eda_core::{solve_peripherals, BoundsNm, Peripheral, PlacementProblem, PointNm};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

fn parse_i64(tok: Option<&str>, field: &str) -> Result<i64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i64>()
        .map_err(|_| format!("invalid i64 for {field}"))
}

fn parse_i32(tok: Option<&str>, field: &str) -> Result<i32, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i32>()
        .map_err(|_| format!("invalid i32 for {field}"))
}

fn parse_u32(tok: Option<&str>, field: &str) -> Result<u32, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<u32>()
        .map_err(|_| format!("invalid u32 for {field}"))
}

fn parse_u64(tok: Option<&str>, field: &str) -> Result<u64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<u64>()
        .map_err(|_| format!("invalid u64 for {field}"))
}

fn parse_i128(tok: Option<&str>, field: &str) -> Result<i128, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i128>()
        .map_err(|_| format!("invalid i128 for {field}"))
}

fn parse_f64_fin(tok: Option<&str>, field: &str) -> Result<f64, String> {
    let v = tok
        .ok_or_else(|| format!("missing {field}"))?
        .parse::<f64>()
        .map_err(|_| format!("invalid f64 for {field}"))?;
    if !v.is_finite() {
        return Err(format!("non-finite f64 for {field}"));
    }
    Ok(v)
}

fn parse_f32(tok: Option<&str>, field: &str) -> Result<f32, String> {
    let v = tok
        .ok_or_else(|| format!("missing {field}"))?
        .parse::<f32>()
        .map_err(|_| format!("invalid f32 for {field}"))?;
    if !v.is_finite() {
        return Err(format!("non-finite f32 for {field}"));
    }
    Ok(v)
}

fn parse_box<'a>(mut it: impl Iterator<Item = &'a str>, label: &str) -> Result<BoundsNm, String> {
    Ok(BoundsNm {
        min_x_nm: parse_i64(it.next(), &format!("{label}.min_x"))?,
        min_y_nm: parse_i64(it.next(), &format!("{label}.min_y"))?,
        max_x_nm: parse_i64(it.next(), &format!("{label}.max_x"))?,
        max_y_nm: parse_i64(it.next(), &format!("{label}.max_y"))?,
    })
}

fn sanitize_field(s: &str) -> String {
    s.replace(['\r', '\n', '\t'], " ")
}

/// Lossless IEEE-754 shortest round-trip formatting compatible with both Rust `f64::parse` and JS `Number()`.
fn fmt_ipc_f64(v: f64) -> String {
    if v.is_nan() {
        "NaN".to_string()
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        }
    } else if v == 0.0 {
        "0".to_string()
    } else if v.abs() >= 1e-4 && v.abs() < 1e7 {
        format!("{v}")
    } else {
        format!("{v:e}")
    }
}

fn write_mna_evidence_and_warnings<W: Write>(
    out: &mut W,
    evidence: &ScopeEvidence,
    warnings: &[TopologyWarning],
    extra_warnings: &[String],
) {
    for tag in &evidence.missing_evidence {
        let _ = writeln!(out, "EVIDENCE {}", sanitize_field(tag));
    }
    for w in warnings {
        let _ = writeln!(out, "WARN {}", sanitize_field(&w.to_string()));
    }
    for msg in extra_warnings {
        let _ = writeln!(out, "WARN {}", sanitize_field(msg));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MnaSimMode {
    SParam2,
    PdnZ11,
    TianAc,
    Tran,
}

struct MnaSimBuilder {
    mode: MnaSimMode,
    p1: f64,
    p2: f64,
    p3: usize,
    node_map: BTreeMap<String, NodeId>,
    next_node: usize,
    elements: Vec<Element>,
    /// Deferred raw node names: resolved read-only against `node_map` AFTER all elements are parsed.
    port1_raw: Option<(String, String, f64)>,
    port2_raw: Option<(String, String, f64)>,
    tian_probe_raw: Option<(String, String)>,
    probe_nodes_raw: Vec<(String, String)>,
    parse_err: Option<String>,
}

impl MnaSimBuilder {
    fn new(mode: MnaSimMode, p1: f64, p2: f64, p3: usize, parse_err: Option<String>) -> Self {
        Self {
            mode,
            p1,
            p2,
            p3,
            node_map: BTreeMap::new(),
            next_node: 1,
            elements: Vec::new(),
            port1_raw: None,
            port2_raw: None,
            tian_probe_raw: None,
            probe_nodes_raw: Vec::new(),
            parse_err,
        }
    }

    fn intern_node(&mut self, name: &str) -> Result<NodeId, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("empty node name".to_string());
        }
        if trimmed == "0" || trimmed.eq_ignore_ascii_case("gnd") {
            return Ok(NodeId::GND);
        }
        if let Some(&id) = self.node_map.get(trimmed) {
            return Ok(id);
        }
        let id = NodeId(self.next_node);
        self.next_node += 1;
        self.node_map.insert(trimmed.to_string(), id);
        Ok(id)
    }

    /// Read-only lookup of an existing external node declared by circuit elements (never creates new IDs!).
    fn lookup_existing_node(&self, name: &str) -> Result<NodeId, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("empty node name".to_string());
        }
        if trimmed == "0" || trimmed.eq_ignore_ascii_case("gnd") {
            return Ok(NodeId::GND);
        }
        self.node_map.get(trimmed).copied().ok_or_else(|| {
            format!("unknown node '{trimmed}' (not referenced by any circuit element)")
        })
    }

    fn resolve_port(&self, raw: &(String, String, f64), label: &str) -> Result<PortSpec, String> {
        let n_pos = self
            .lookup_existing_node(&raw.0)
            .map_err(|e| format!("{label} n_pos: {e}"))?;
        let n_neg = self
            .lookup_existing_node(&raw.1)
            .map_err(|e| format!("{label} n_neg: {e}"))?;
        if n_pos == n_neg {
            return Err(format!("{label} positive and negative nodes must be distinct"));
        }
        Ok(PortSpec {
            n_pos,
            n_neg,
            z0_ohm: raw.2,
        })
    }

    fn execute_and_write<W: Write>(self, out: &mut W) {
        if let Some(err) = self.parse_err {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&err));
            return;
        }
        let t0 = std::time::Instant::now();
        let lcfg = LinearSolverConfig::default();

        match self.mode {
            MnaSimMode::SParam2 => {
                let res = (|| -> Result<eda_core::mna_spice::SParam2Result, String> {
                    let p1_raw = self
                        .port1_raw
                        .as_ref()
                        .ok_or_else(|| "SPARAM2 requires PORT 1".to_string())?;
                    let p2_raw = self
                        .port2_raw
                        .as_ref()
                        .ok_or_else(|| "SPARAM2 requires PORT 2".to_string())?;
                    let p1 = self.resolve_port(p1_raw, "PORT 1")?;
                    let p2 = self.resolve_port(p2_raw, "PORT 2")?;
                    let freqs = logspace_hz(self.p1, self.p2, self.p3).map_err(|e| e.to_string())?;
                    solve_sparam2(&self.elements, p1, p2, &freqs, &lcfg).map_err(|e| e.to_string())
                })();
                match res {
                    Ok(r) => {
                        let solve_us = t0.elapsed().as_micros();
                        let _ = writeln!(
                            out,
                            "OK_MNA_SIM SPARAM2 {} {} {} {} {} {} {} {} {}",
                            r.points.len(),
                            fmt_ipc_f64(r.f_lo_hz),
                            fmt_ipc_f64(r.f_hi_hz),
                            fmt_ipc_f64(r.f0_hz),
                            fmt_ipc_f64(r.il_min_db),
                            fmt_ipc_f64(r.il_f0_db),
                            fmt_ipc_f64(r.s11_f0_db),
                            fmt_ipc_f64(r.ripple_db),
                            solve_us
                        );
                        for pt in &r.points {
                            let _ = writeln!(
                                out,
                                "SPT {} {} {} {} {} {} {}",
                                fmt_ipc_f64(pt.freq_hz),
                                fmt_ipc_f64(pt.s11.db20()),
                                fmt_ipc_f64(pt.s11.arg_deg()),
                                fmt_ipc_f64(pt.s21.db20()),
                                fmt_ipc_f64(pt.s21.arg_deg()),
                                fmt_ipc_f64(pt.s12.db20()),
                                fmt_ipc_f64(pt.s22.db20())
                            );
                        }
                        write_mna_evidence_and_warnings(out, &r.evidence, &r.warnings, &[]);
                        let _ = writeln!(out, "END");
                    }
                    Err(msg) => {
                        let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                    }
                }
            }
            MnaSimMode::TianAc => {
                let res = (|| -> Result<eda_core::mna_spice::TianAcResult, String> {
                    let (e_name, f_name) = self
                        .tian_probe_raw
                        .as_ref()
                        .ok_or_else(|| "TIAN_AC requires TIAN_PROBE".to_string())?;
                    let ne = self
                        .lookup_existing_node(e_name)
                        .map_err(|e| format!("TIAN_PROBE node_e: {e}"))?;
                    let nf = self
                        .lookup_existing_node(f_name)
                        .map_err(|e| format!("TIAN_PROBE node_f: {e}"))?;
                    let freqs = logspace_hz(self.p1, self.p2, self.p3).map_err(|e| e.to_string())?;
                    solve_tian_ac(&self.elements, ne, nf, &freqs, &lcfg).map_err(|e| e.to_string())
                })();
                match res {
                    Ok(r) => {
                        let solve_us = t0.elapsed().as_micros();
                        let _ = writeln!(
                            out,
                            "OK_MNA_SIM TIAN_AC {} {} {} {} {} {} {} {}",
                            r.points.len(),
                            fmt_ipc_f64(r.f_0db_hz),
                            fmt_ipc_f64(r.pm_deg),
                            fmt_ipc_f64(r.f_180_hz),
                            fmt_ipc_f64(r.gm_db),
                            fmt_ipc_f64(r.pm_mid_deg),
                            fmt_ipc_f64(r.max_rev_db),
                            solve_us
                        );
                        for pt in &r.points {
                            let _ = writeln!(
                                out,
                                "TPT {} {} {} {} {}",
                                fmt_ipc_f64(pt.freq_hz),
                                fmt_ipc_f64(pt.t_true.db20()),
                                fmt_ipc_f64(pt.t_true.arg_deg()),
                                fmt_ipc_f64(pt.t_normal.db20()),
                                fmt_ipc_f64(pt.t_reverse.db20())
                            );
                        }
                        write_mna_evidence_and_warnings(out, &r.evidence, &r.warnings, &[]);
                        let _ = writeln!(out, "END");
                    }
                    Err(msg) => {
                        let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                    }
                }
            }
            MnaSimMode::PdnZ11 => {
                let res = (|| -> Result<eda_core::mna_spice::PdnZ11Result, String> {
                    let p1_raw = self
                        .port1_raw
                        .as_ref()
                        .ok_or_else(|| "PDN_Z11 requires PORT 1".to_string())?;
                    let p1 = self.resolve_port(p1_raw, "PORT 1")?;
                    let freqs = logspace_hz(self.p1, self.p2, self.p3).map_err(|e| e.to_string())?;
                    solve_pdn_z11(&self.elements, p1, &freqs, &lcfg).map_err(|e| e.to_string())
                })();
                match res {
                    Ok(r) => {
                        let solve_us = t0.elapsed().as_micros();
                        let _ = writeln!(
                            out,
                            "OK_MNA_SIM PDN_Z11 {} {} {} {} {} {}",
                            r.points.len(),
                            fmt_ipc_f64(r.z_max_ohm),
                            fmt_ipc_f64(r.f_zmax_hz),
                            r.srf_valleys.len(),
                            r.anti_peaks.len(),
                            solve_us
                        );
                        for &(f, z) in &r.srf_valleys {
                            let _ = writeln!(out, "SRF {} {}", fmt_ipc_f64(f), fmt_ipc_f64(z));
                        }
                        for &(f, z) in &r.anti_peaks {
                            let _ = writeln!(out, "ANTI {} {}", fmt_ipc_f64(f), fmt_ipc_f64(z));
                        }
                        for pt in &r.points {
                            let _ = writeln!(
                                out,
                                "ZPT {} {} {}",
                                fmt_ipc_f64(pt.freq_hz),
                                fmt_ipc_f64(pt.z11.abs()),
                                fmt_ipc_f64(pt.z11.arg_deg())
                            );
                        }
                        write_mna_evidence_and_warnings(out, &r.evidence, &r.warnings, &[]);
                        let _ = writeln!(out, "END");
                    }
                    Err(msg) => {
                        let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                    }
                }
            }
            MnaSimMode::Tran => {
                // Validate ALL probe node references, solve transient & DC target, and build
                // STAT + WPT payloads strictly BEFORE emitting any `OK_MNA_SIM TRAN` header!
                let res = (|| -> Result<
                    (
                        Vec<eda_core::mna_spice::TransientProbeStat>,
                        Vec<(f64, Vec<f64>)>,
                        ScopeEvidence,
                        Vec<TopologyWarning>,
                        Vec<String>,
                    ),
                    String,
                > {
                    let mut resolved_probes: Vec<(String, NodeId)> =
                        Vec::with_capacity(self.probe_nodes_raw.len());
                    for (label, node_name) in &self.probe_nodes_raw {
                        let node = self
                            .lookup_existing_node(node_name)
                            .map_err(|e| format!("PROBE_NODE '{label}': {e}"))?;
                        resolved_probes.push((label.clone(), node));
                    }

                    let mna = compile_circuit(
                        &self.elements,
                        AnalysisKind::Transient,
                        GminPolicy::StrictError,
                    )
                    .map_err(|e| e.to_string())?;
                    for (label, node) in &resolved_probes {
                        mna.node_var_checked(*node)
                            .map_err(|e| format!("PROBE_NODE '{label}': {e}"))?;
                    }

                    // Do NOT swallow DC target errors silently: propagate failure reason via WARN & target_valid=false.
                    let dc_target_res = compile_circuit(
                        &self.elements,
                        AnalysisKind::Dc,
                        GminPolicy::StrictError,
                    )
                    .and_then(|dm| solve_dc(&dm, &lcfg).map(|sol| (dm, sol)))
                    .map_err(|e| e.to_string());

                    let mut tcfg = TransientConfig::default();
                    tcfg.h_min = self.p1;
                    tcfg.h_init = self.p1;
                    tcfg.h_max = self.p1;
                    tcfg.t_stop = self.p2;
                    tcfg.fixed_step = true;
                    tcfg.use_dc_op_init = false;
                    tcfg.be_startup_steps = 0;
                    tcfg.method = TransientMethod::TrBdf2;
                    tcfg.out_stride = 1; // Keep dense trajectory for exact STAT settling/overshoot!
                    let tr = solve_transient(&mna, &tcfg).map_err(|e| e.to_string())?;

                    let mut extra_warnings = Vec::new();
                    let dc_err_reason = match &dc_target_res {
                        Ok(_) => None,
                        Err(reason) => {
                            extra_warnings.push(format!(
                                "tran_steady_state_target_unavailable: {reason}"
                            ));
                            Some(reason.clone())
                        }
                    };
                    if resolved_probes.is_empty() {
                        extra_warnings.push(
                            "tran_no_probe_nodes: WPT lines contain timestamp column only"
                                .to_string(),
                        );
                    }

                    let mut stats = Vec::with_capacity(resolved_probes.len());
                    for (label, node) in &resolved_probes {
                        let (tgt_val, tgt_src, tgt_reason) = match &dc_target_res {
                            Ok((dc_mna, dc_sol)) => {
                                let v_dc = dc_sol
                                    .try_node_voltage(dc_mna, *node)
                                    .map_err(|e| format!("DC target lookup for '{label}': {e}"))?;
                                (Some(v_dc), TargetSource::DcOperatingPoint, None)
                            }
                            Err(_) => (None, TargetSource::Unavailable, dc_err_reason.clone()),
                        };
                        let st = compute_transient_probe_stats_checked(
                            &mna,
                            label.clone(),
                            &tr.samples,
                            *node,
                            tgt_val,
                            tgt_src,
                            tgt_reason,
                        )
                        .map_err(|e| e.to_string())?;
                        stats.push(st);
                    }

                    let stride = self.p3.max(1);
                    let n_total = tr.samples.len();
                    let mut wpts: Vec<(f64, Vec<f64>)> = Vec::new();
                    for (i, s) in tr.samples.iter().enumerate() {
                        if i % stride == 0 || i + 1 == n_total {
                            let mut vals = Vec::with_capacity(resolved_probes.len());
                            for (_, node) in &resolved_probes {
                                vals.push(
                                    s.try_node_voltage(&mna, *node).map_err(|e| e.to_string())?,
                                );
                            }
                            wpts.push((s.t, vals));
                        }
                    }

                    Ok((stats, wpts, tr.evidence, tr.warnings, extra_warnings))
                })();
                match res {
                    Ok((stats, wpts, evidence, warnings, extra_warnings)) => {
                        let solve_us = t0.elapsed().as_micros();
                        let _ = writeln!(out, "OK_MNA_SIM TRAN {} {}", wpts.len(), solve_us);
                        for st in &stats {
                            let _ = writeln!(
                                out,
                                "STAT\t{}\t{}\t{}\t{}\t{}",
                                sanitize_field(&st.label),
                                fmt_ipc_f64(st.v_final),
                                fmt_ipc_f64(st.overshoot_pct),
                                fmt_ipc_f64(st.t_settle_12b_s.unwrap_or(f64::NAN)),
                                fmt_ipc_f64(st.t_settle_16b_s.unwrap_or(f64::NAN))
                            );
                        }
                        // WPT wire contract: `WPT <t_s> [<v_probe_0> ...]` (1 + probe_nodes.len() numeric columns).
                        // With 0 probes, emits `WPT <t_s>` cleanly alongside `WARN tran_no_probe_nodes`.
                        for (t_s, vals) in &wpts {
                            let _ = write!(out, "WPT {}", fmt_ipc_f64(*t_s));
                            for &v in vals {
                                let _ = write!(out, " {}", fmt_ipc_f64(v));
                            }
                            let _ = writeln!(out);
                        }
                        write_mna_evidence_and_warnings(out, &evidence, &warnings, &extra_warnings);
                        let _ = writeln!(out, "END");
                    }
                    Err(msg) => {
                        let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                    }
                }
            }
        }
    }
}

enum ActiveFrame {
    None,
    Problem {
        gap_nm: i64,
        grid_nm: i64,
        max_reach_nm: i64,
        usable: Option<BoundsNm>,
        anchor: Option<BoundsNm>,
        obstacles: Vec<BoundsNm>,
        parts: Vec<Peripheral>,
        parse_err: Option<String>,
    },
    Route3D {
        grid_nm: i64,
        track_width_nm: i64,
        clearance_nm: i64,
        via_hole_nm: i64,
        via_diameter_nm: i64,
        allow_vias: bool,
        layers: Vec<i32>,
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
    },
    Relaxed {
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
    },
    Clearance {
        gap_nm: i64,
        grid_nm: i64,
        usable: Option<BoundsNm>,
        fixed: Vec<AuditFixed>,
        obstacles: Vec<BoundsNm>,
        parts: Vec<AuditPart>,
        parse_err: Option<String>,
    },
    GnnInfer {
        top_k: usize,
        onnx_path: Option<PathBuf>,
        templates_jsonl_path: Option<PathBuf>,
        template_index_path: Option<PathBuf>,
        node_feats: Vec<[f32; NODE_FEAT_DIM]>,
        edges: Vec<(usize, usize, usize)>,
        pairs: Vec<GnnPairInput>,
        parse_err: Option<String>,
    },
    TuneSingle {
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
    },
    TuneDiff {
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
    },
    BusDiag {
        layers: Vec<i32>,
        lanes: Vec<BusLane>,
        parse_err: Option<String>,
    },
    Legalize {
        edge_clearance_nm: i64,
        part_clearance_nm: i64,
        grid_nm: i64,
        grid_origin: PointNm,
        via_radius_nm: i64,
        via_clearance_nm: i64,
        search_radius_nm: i64,
        max_candidates_per_part: usize,
        max_total_checks: usize,
        usable: Option<BoundsNm>,
        outer_polygon: Vec<PointNm>,
        holes: Vec<Vec<PointNm>>,
        obstacles: Vec<FixedObstacleV2>,
        parts: Vec<PartV2>,
        parse_err: Option<String>,
    },
    BusPlan {
        grid_nm: i64,
        router_grid_nm: i64,
        pitch_nm: i64,
        lane_width_nm: i64,
        clearance_nm: i64,
        via_diameter_nm: i64,
        via_hole_nm: i64,
        via_gap_nm: i64,
        same_lane_via_gap_nm: i64,
        max_crossing_states: usize,
        max_layer_states: usize,
        max_backbones: usize,
        available_layers: Vec<i32>,
        frame: Option<BusFrameSpec>,
        lanes: Vec<BusPlanLane>,
        crossing_windows: Vec<CrossingWindowNm>,
        fixed_keepouts: Vec<(i32, BoundsNm)>,
        via_keepout: Vec<BoundsNm>,
        max_changes_per_lane: usize,
        global_allowed_layer_mask: u64,
        parse_err: Option<String>,
    },
    TuneBus {
        group_name: String,
        inter_lane_clearance_nm: i64,
        obstacle_clearance_nm: i64,
        max_candidates_per_lane: usize,
        stackup: LayerStackupTiming,
        target: Option<TargetDelaySpec>,
        regions: Vec<SharedCavityRegion>,
        lanes: Vec<BusTuneLaneSpec>,
        parse_err: Option<String>,
    },
    MnaSim(MnaSimBuilder),
    SiPiAudit(SiPiAuditBuilder),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SiPiAuditMode {
    DecoupleLoop,
    DiffPair,
    CrystalGuard,
    MissingComp,
    RefReturn,
    ThermalPad,
}

impl SiPiAuditMode {
    fn tag(self) -> &'static str {
        match self {
            Self::DecoupleLoop => "DECOUPLE_LOOP",
            Self::DiffPair => "DIFF_PAIR",
            Self::CrystalGuard => "CRYSTAL_GUARD",
            Self::MissingComp => "MISSING_COMP",
            Self::RefReturn => "REF_RETURN",
            Self::ThermalPad => "THERMAL_PAD",
        }
    }
}

fn verdict_tag(v: Verdict) -> &'static str {
    match v {
        Verdict::Pass => "Pass",
        Verdict::Fail => "Fail",
        Verdict::Unknown => "Unknown",
        Verdict::Na => "Na",
        Verdict::Waived => "Waived",
    }
}

struct SiPiAuditBuilder {
    mode: SiPiAuditMode,
    rule_id: String,
    parse_err: Option<String>,
    // DecoupleLoop
    ic_ref: String,
    cap_ref: String,
    max_loop_area_mm2: f64,
    has_ref_plane: bool,
    has_return_copper: bool,
    loop_vertices: Vec<Point3Nm>,
    // DiffPair
    pair_name: String,
    pos_segments: Vec<DiffSegment>,
    neg_segments: Vec<DiffSegment>,
    pos_vias: Vec<DiffVia>,
    neg_vias: Vec<DiffVia>,
    pos_via_height_nm: i64,
    neg_via_height_nm: i64,
    max_skew_mm: f64,
    min_edge_gap_mm: f64,
    max_edge_gap_mm: f64,
    min_parallel_ratio: f64,
    cos_angle_min: f64,
    max_uncoupled_span_mm: Option<f64>,
    // CrystalGuard
    crystal_ref: String,
    sensitive_layer: i32,
    keepout_clearance_mm: f64,
    require_ring: bool,
    ring_gnd: bool,
    max_via_spacing_mm: f64,
    sensitive_points: Vec<PointNm>,
    foreign_segments: Vec<ForeignCopperSegment>,
    guard_ring_poly: Vec<PointNm>,
    guard_via_points: Vec<PointNm>,
    // MissingComp
    slots: Vec<DemandSlot>,
    installed: Vec<InstalledPassive>,
    // RefReturn
    ref_plane_bounds: Option<BoundsNm>,
    ref_plane_voids: Vec<BoundsNm>,
    signal_traces: Vec<TraceSeg2D>,
    transitions: Vec<SignalViaTransition>,
    gnd_return_vias: Vec<PointNm>,
    has_gnd_return_vias_flag: bool,
    min_void_clearance_mm: f64,
    min_plane_edge_mm: f64,
    max_return_via_dist_mm: f64,
    max_via_stub_mm: Option<f64>,
    // ThermalPad
    epad_bounds: BoundsNm,
    thermal_vias: Vec<ThermalViaCandidate>,
    min_in_pad_vias: usize,
    min_density_per_mm2: f64,
    max_coverage_radius_mm: f64,
    require_solid_connection: bool,
}

impl SiPiAuditBuilder {
    fn new(mode: SiPiAuditMode, rule_id: String, parse_err: Option<String>) -> Self {
        Self {
            mode,
            rule_id,
            parse_err,
            ic_ref: String::new(),
            cap_ref: String::new(),
            max_loop_area_mm2: 20.0,
            has_ref_plane: false,
            has_return_copper: false,
            loop_vertices: Vec::new(),
            pair_name: String::new(),
            pos_segments: Vec::new(),
            neg_segments: Vec::new(),
            pos_vias: Vec::new(),
            neg_vias: Vec::new(),
            pos_via_height_nm: 0,
            neg_via_height_nm: 0,
            max_skew_mm: 0.5,
            min_edge_gap_mm: 0.1,
            max_edge_gap_mm: 0.5,
            min_parallel_ratio: 0.7,
            cos_angle_min: 0.98,
            max_uncoupled_span_mm: None,
            crystal_ref: String::new(),
            sensitive_layer: 1,
            keepout_clearance_mm: 0.5,
            require_ring: false,
            ring_gnd: false,
            max_via_spacing_mm: 2.0,
            sensitive_points: Vec::new(),
            foreign_segments: Vec::new(),
            guard_ring_poly: Vec::new(),
            guard_via_points: Vec::new(),
            slots: Vec::new(),
            installed: Vec::new(),
            ref_plane_bounds: None,
            ref_plane_voids: Vec::new(),
            signal_traces: Vec::new(),
            transitions: Vec::new(),
            gnd_return_vias: Vec::new(),
            has_gnd_return_vias_flag: false,
            min_void_clearance_mm: 0.25,
            min_plane_edge_mm: 0.5,
            max_return_via_dist_mm: 2.5,
            max_via_stub_mm: None,
            epad_bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 0, max_y_nm: 0 },
            thermal_vias: Vec::new(),
            min_in_pad_vias: 4,
            min_density_per_mm2: 0.25,
            max_coverage_radius_mm: 1.5,
            require_solid_connection: true,
        }
    }

    fn write_finding<W: Write>(
        out: &mut W,
        mode: SiPiAuditMode,
        finding: &AuditFinding,
        metrics: &[(&str, String)],
    ) {
        let lo = finding.observed_lo.map(fmt_ipc_f64).unwrap_or_else(|| "NaN".to_string());
        let hi = finding.observed_hi.map(fmt_ipc_f64).unwrap_or_else(|| "NaN".to_string());
        let lim = finding.limit.map(fmt_ipc_f64).unwrap_or_else(|| "NaN".to_string());
        let _ = writeln!(
            out,
            "OK_SIPI_AUDIT\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            mode.tag(),
            verdict_tag(finding.status),
            sanitize_field(&finding.rule_id),
            lo,
            hi,
            lim,
            sanitize_field(&finding.unit)
        );
        let _ = writeln!(out, "WITNESS\t{}", sanitize_field(&finding.witness));
        for e in &finding.entity_ids {
            let _ = writeln!(out, "ENTITY\t{}", sanitize_field(e));
        }
        for m in &finding.missing {
            let _ = writeln!(out, "MISSING\t{}", sanitize_field(m));
        }
        for (k, v) in metrics {
            let _ = writeln!(out, "METRIC\t{}\t{}", sanitize_field(k), sanitize_field(v));
        }
        let _ = writeln!(out, "END");
    }

    fn execute_and_write<W: Write>(self, out: &mut W) {
        if let Some(err) = self.parse_err {
            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&err));
            return;
        }
        match self.mode {
            SiPiAuditMode::DecoupleLoop => {
                let finding = audit_decoupling_loop(&DecouplingLoopSpec {
                    rule_id: self.rule_id,
                    ic_ref: self.ic_ref,
                    cap_ref: self.cap_ref,
                    loop_vertices: self.loop_vertices,
                    max_loop_area_mm2: self.max_loop_area_mm2,
                    has_reference_plane_geometry: self.has_ref_plane,
                    has_continuous_return_copper: self.has_return_copper,
                });
                Self::write_finding(out, self.mode, &finding, &[]);
            }
            SiPiAuditMode::DiffPair => {
                let res = audit_diff_pair(&DiffPairAuditSpec {
                    rule_id: self.rule_id,
                    pair_name: self.pair_name,
                    pos_segments: self.pos_segments,
                    neg_segments: self.neg_segments,
                    pos_via_height_nm: self.pos_via_height_nm,
                    neg_via_height_nm: self.neg_via_height_nm,
                    pos_vias: self.pos_vias,
                    neg_vias: self.neg_vias,
                    max_skew_mm: self.max_skew_mm,
                    min_edge_gap_mm: self.min_edge_gap_mm,
                    max_edge_gap_mm: self.max_edge_gap_mm,
                    min_parallel_ratio: self.min_parallel_ratio,
                    cos_angle_min: self.cos_angle_min,
                    max_uncoupled_span_mm: self.max_uncoupled_span_mm,
                });
                let metrics = [
                    ("len_pos_mm", fmt_ipc_f64(res.len_pos_mm)),
                    ("len_neg_mm", fmt_ipc_f64(res.len_neg_mm)),
                    ("delta_len_mm", fmt_ipc_f64(res.delta_len_mm)),
                    ("coupled_len_mm", fmt_ipc_f64(res.coupled_len_mm)),
                    ("parallel_ratio", fmt_ipc_f64(res.parallel_ratio)),
                    ("max_uncoupled_span_mm", fmt_ipc_f64(res.max_uncoupled_span_mm)),
                    ("pos_continuous", if res.pos_continuous { "1".to_string() } else { "0".to_string() }),
                    ("neg_continuous", if res.neg_continuous { "1".to_string() } else { "0".to_string() }),
                    ("ref_plane_known", if res.ref_plane_known { "1".to_string() } else { "0".to_string() }),
                    ("commit_ready", if res.commit_ready { "1".to_string() } else { "0".to_string() }),
                ];
                Self::write_finding(out, self.mode, &res.finding, &metrics);
            }
            SiPiAuditMode::CrystalGuard => {
                let finding = audit_crystal_guard(&CrystalGuardSpec {
                    rule_id: self.rule_id,
                    crystal_ref: self.crystal_ref,
                    sensitive_layer: self.sensitive_layer,
                    sensitive_points: self.sensitive_points,
                    keepout_clearance_mm: self.keepout_clearance_mm,
                    foreign_segments: self.foreign_segments,
                    require_closed_guard_ring: self.require_ring,
                    guard_ring_poly: self.guard_ring_poly,
                    guard_ring_connected_to_gnd: self.ring_gnd,
                    guard_via_points: self.guard_via_points,
                    max_guard_via_spacing_mm: self.max_via_spacing_mm,
                });
                Self::write_finding(out, self.mode, &finding, &[]);
            }
            SiPiAuditMode::MissingComp => {
                let res = audit_missing_components(&self.rule_id, &self.slots, &self.installed);
                let metrics = [
                    ("matched_count", res.matched_slots.len().to_string()),
                    ("unsatisfied_count", res.unsatisfied_slots.len().to_string()),
                    ("unsatisfied_slots", res.unsatisfied_slots.join(",")),
                ];
                Self::write_finding(out, self.mode, &res.finding, &metrics);
            }
            SiPiAuditMode::RefReturn => {
                let finding = audit_reference_return_path(
                    &self.rule_id,
                    &ReferenceReturnSpec {
                        signal_traces: self.signal_traces,
                        ref_plane_bounds: self.ref_plane_bounds,
                        ref_plane_voids: self.ref_plane_voids,
                        min_void_clearance_mm: self.min_void_clearance_mm,
                        min_plane_edge_mm: self.min_plane_edge_mm,
                        transitions: self.transitions,
                        gnd_return_vias: if self.has_gnd_return_vias_flag || !self.gnd_return_vias.is_empty() {
                            Some(self.gnd_return_vias)
                        } else {
                            None
                        },
                        max_return_via_dist_mm: self.max_return_via_dist_mm,
                        max_via_stub_mm: self.max_via_stub_mm,
                    },
                );
                Self::write_finding(out, self.mode, &finding, &[]);
            }
            SiPiAuditMode::ThermalPad => {
                let res = audit_thermal_pad_vias(
                    &self.rule_id,
                    &ThermalPadAuditSpec {
                        epad_bounds: self.epad_bounds,
                        vias: self.thermal_vias,
                        min_in_pad_vias: self.min_in_pad_vias,
                        min_density_per_mm2: self.min_density_per_mm2,
                        max_coverage_radius_mm: self.max_coverage_radius_mm,
                        require_solid_connection: self.require_solid_connection,
                    },
                );
                let metrics = [
                    ("in_pad_valid_count", res.in_pad_valid_count.to_string()),
                    ("density_per_mm2", fmt_ipc_f64(res.density_per_mm2)),
                    (
                        "max_corner_dist_mm",
                        res.max_corner_dist_mm.map(fmt_ipc_f64).unwrap_or_else(|| "NaN".to_string()),
                    ),
                ];
                Self::write_finding(out, self.mode, &res.finding, &metrics);
            }
        }
    }
}

fn main() {
    // Accept `--version` (prints SemVer build version and exits) or `--serve` (persistent worker).
    for arg in std::env::args().skip(1) {
        if arg == "--version" || arg == "-V" {
            println!("eda-core-cli {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        if arg != "--serve" {
            eprintln!("eda-core-cli: unknown argument: {arg}");
            std::process::exit(2);
        }
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    if !process_stream(stdin.lock(), &mut out) {
        std::process::exit(1);
    }
}

fn process_stream<R: BufRead, W: Write>(reader: R, out: &mut W) -> bool {
    let mut frame = ActiveFrame::None;
    let mut gnn_engine: Option<SubcircuitGnnEngine> = None;

    for raw_line in reader.lines() {
        let line = match raw_line {
            Ok(l) => l,
            Err(e) => {
                let _ = writeln!(out, "ERR io error: {e}\nEND");
                let _ = out.flush();
                return false;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if matches!(frame, ActiveFrame::None) {
            if trimmed == "PING" {
                let _ = writeln!(out, "PONG\nEND");
                let _ = out.flush();
                continue;
            }
            if trimmed == "VERSION" {
                let _ = writeln!(out, "VERSION {}\nEND", env!("CARGO_PKG_VERSION"));
                let _ = out.flush();
                continue;
            }
            if trimmed == "QUIT" {
                let _ = writeln!(out, "BYE\nEND");
                let _ = out.flush();
                break;
            }
        }

        if trimmed == "END" {
            match std::mem::replace(&mut frame, ActiveFrame::None) {
                ActiveFrame::None => continue,
                ActiveFrame::Problem {
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    usable,
                    anchor,
                    obstacles,
                    parts,
                    parse_err,
                } => {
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
                    let _ = out.flush();
                }
                ActiveFrame::Route3D {
                    grid_nm,
                    track_width_nm,
                    clearance_nm,
                    via_hole_nm,
                    via_diameter_nm,
                    allow_vias,
                    layers,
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
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match (window, usable) {
                            (Some(win), Some(us)) => route_3d_materialized(&Route3DRequest {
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
                            }),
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
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::Relaxed {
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
                } => {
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
                    let _ = out.flush();
                }
                ActiveFrame::Clearance {
                    gap_nm,
                    grid_nm,
                    usable,
                    fixed,
                    obstacles,
                    parts,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        match usable {
                            Some(u) => Ok(audit_clearance(&ClearanceRequest {
                                usable: u,
                                gap_nm,
                                grid_nm,
                                fixed,
                                obstacles,
                                parts,
                            })),
                            None => Err("missing USABLE".to_string()),
                        }
                    };
                    match result {
                        Ok(conflicts) => {
                            let _ = writeln!(out, "OK_CLEARANCE {}", conflicts.len());
                            for c in conflicts {
                                let hits = c
                                    .collides_with
                                    .iter()
                                    .map(|s| sanitize_field(s).replace(',', ";"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let slots = c
                                    .nearest_free
                                    .iter()
                                    .map(|o| format!("{}:{}", o.right_mm_x1000, o.up_mm_x1000))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "CONFLICT\t{}\t{}\t{}",
                                    sanitize_field(&c.ref_name),
                                    hits,
                                    slots
                                );
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::GnnInfer {
                    top_k,
                    onnx_path,
                    templates_jsonl_path,
                    template_index_path,
                    node_feats,
                    edges,
                    pairs,
                    parse_err,
                } => {
                    let result = (|| -> Result<eda_core::gnn::GnnInferResult, String> {
                        if let Some(err) = parse_err {
                            return Err(err);
                        }
                        let model_path = onnx_path
                            .ok_or_else(|| "missing GMODEL directive with onnx path".to_string())?;
                        let needs_load = match &gnn_engine {
                            Some(eng) => !eng.matches_paths(
                                &model_path,
                                templates_jsonl_path.as_deref(),
                                template_index_path.as_deref(),
                            ),
                            None => true,
                        };
                        if needs_load {
                            gnn_engine = Some(SubcircuitGnnEngine::load(
                                &model_path,
                                templates_jsonl_path.as_deref(),
                                template_index_path.as_deref(),
                            )?);
                        }
                        let eng = gnn_engine
                            .as_ref()
                            .ok_or_else(|| "GNN engine unavailable".to_string())?;
                        eng.infer(&GnnInferRequest {
                            node_feats,
                            edges,
                            pairs,
                            top_k,
                        })
                    })();
                    match result {
                        Ok(res) => {
                            let _ = writeln!(
                                out,
                                "OK_GNN {} {} {} {} {} {} {} {}",
                                res.role_logits.len(),
                                res.ownership_logits.len(),
                                res.templates.len(),
                                res.elapsed_us,
                                res.model_info.arch,
                                res.model_info.num_relations,
                                res.model_info.pair_feat_dim,
                                res.model_info.prior_dim
                            );
                            for (idx, probs) in res.role_probs.iter().enumerate() {
                                let best = res.role_argmax[idx];
                                let probs_str = probs
                                    .iter()
                                    .map(|p| format!("{p:.6}"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "GROLE\t{}\t{}\t{:.6}\t{}",
                                    idx, best, probs[best], probs_str
                                );
                            }
                            for (idx, (&logit, &prob)) in res
                                .ownership_logits
                                .iter()
                                .zip(res.ownership_probs.iter())
                                .enumerate()
                            {
                                let _ = writeln!(out, "GOWN\t{}\t{:.6}\t{:.6}", idx, logit, prob);
                            }
                            for (idx, prior) in res.placement_priors.iter().enumerate() {
                                let raw_str = prior
                                    .raw
                                    .iter()
                                    .map(|v| format!("{v:.6}"))
                                    .collect::<Vec<_>>()
                                    .join(",");
                                let _ = writeln!(
                                    out,
                                    "GPRIOR\t{}\t{:.4}\t{}\t{:.5},{:.5},{:.5}\t{:.5}\t{:.5}\t{}",
                                    idx,
                                    prior.pred_dist_mm,
                                    prior.orient_argmax,
                                    prior.orient_probs[0],
                                    prior.orient_probs[1],
                                    prior.orient_probs[2],
                                    prior.chain_rank_norm,
                                    prior.same_layer_prob,
                                    raw_str
                                );
                            }
                            for tpl in res.templates {
                                let _ = writeln!(
                                    out,
                                    "GTPL\t{}\t{:.5}\t{:.5}\t{:.5}\t{}",
                                    tpl.rank,
                                    tpl.score,
                                    tpl.emb_cos,
                                    tpl.hist_cos,
                                    sanitize_field(&tpl.raw_json_line)
                                );
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::TuneSingle {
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
                } => {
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
                    let _ = out.flush();
                }
                ActiveFrame::TuneDiff {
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
                } => {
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
                    let _ = out.flush();
                }
                ActiveFrame::BusDiag {
                    layers,
                    lanes,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else {
                        diagnose_bus_window(&lanes, &layers).map_err(|e| format!("{e:?}"))
                    };
                    match result {
                        Ok(d) => {
                            let lb = d.two_layer_same_side_via_lower_bound.map(|v| v as i64).unwrap_or(-1);
                            let _ = writeln!(
                                out,
                                "OK_BUS_DIAG {} {} {} {} {} {} {} {} {}",
                                d.lane_count,
                                d.inversions.len(),
                                d.mandatory_precedences.len(),
                                d.lis_length,
                                if d.all_same_side { 1 } else { 0 },
                                lb,
                                d.polarity_swap_required.len(),
                                d.planar_backbone_lanes.len(),
                                d.disjunctive_triples.len()
                            );
                            for inv in d.inversions {
                                let _ = writeln!(out, "INV {} {}", inv.i, inv.j);
                            }
                            for pr in d.mandatory_precedences {
                                let _ = writeln!(
                                    out,
                                    "PREC {} {} {} {}",
                                    pr.earlier.i, pr.earlier.j, pr.later.i, pr.later.j
                                );
                            }
                            for dj in d.disjunctive_triples {
                                let _ = writeln!(
                                    out,
                                    "DISJ {} {} {} {} {} {}",
                                    dj.middle.i, dj.middle.j, dj.outer_a.i, dj.outer_a.j, dj.outer_b.i, dj.outer_b.j
                                );
                            }
                            for lid in d.polarity_swap_required {
                                let _ = writeln!(out, "POL_SWAP\t{}", sanitize_field(&lid));
                            }
                            for lid in d.planar_backbone_lanes {
                                let _ = writeln!(out, "PLANAR\t{}", sanitize_field(&lid));
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::Legalize {
                    edge_clearance_nm,
                    part_clearance_nm,
                    grid_nm,
                    grid_origin,
                    via_radius_nm,
                    via_clearance_nm,
                    search_radius_nm,
                    max_candidates_per_part,
                    max_total_checks,
                    usable,
                    outer_polygon,
                    holes,
                    obstacles,
                    parts,
                    parse_err,
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else if let Some(u) = usable {
                        let req = LegalizeRequest {
                            board: BoardV2 {
                                outer_polygon,
                                holes,
                                usable_rect: u,
                                edge_clearance_nm,
                                part_clearance_nm,
                                via_radius_nm,
                                via_clearance_nm,
                                grid_origin,
                                grid_nm,
                            },
                            obstacles,
                            parts,
                            flow_chains: Vec::new(),
                            diff_pairs: Vec::new(),
                            search_radius_nm,
                            max_candidates_per_part,
                            max_total_checks,
                        };
                        Ok(project_pcb_layout(&req))
                    } else {
                        Err("LEGALIZE missing USABLE".to_string())
                    };
                    match result {
                        Ok(r) => {
                            let st = match &r.status {
                                LegalizeStatus::Feasible => "feasible",
                                LegalizeStatus::NoLegalPlacement => "no_legal",
                                LegalizeStatus::BudgetExceeded => "budget_exceeded",
                                LegalizeStatus::Unsupported(_) => "unsupported",
                            };
                            let _ = writeln!(
                                out,
                                "OK_LEGALIZE {} {} {} {}",
                                st,
                                r.checks_used,
                                r.placements.len(),
                                r.violations.len()
                            );
                            for pl in r.placements {
                                let (vx, vy) = match pl.via_witness {
                                    Some(pt) => (pt.x_nm.to_string(), pt.y_nm.to_string()),
                                    None => (String::new(), String::new()),
                                };
                                let _ = writeln!(
                                    out,
                                    "LPOSE\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                    sanitize_field(&pl.id),
                                    pl.origin.x_nm,
                                    pl.origin.y_nm,
                                    pl.pose,
                                    pl.world_courtyard.min_x_nm,
                                    pl.world_courtyard.min_y_nm,
                                    pl.world_courtyard.max_x_nm,
                                    pl.world_courtyard.max_y_nm,
                                    pl.layer_mask,
                                    vx,
                                    vy
                                );
                            }
                            for v in r.violations {
                                let _ = writeln!(out, "LVIOL\t{}", sanitize_field(&v));
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::BusPlan {
                    available_layers,
                    frame: bus_frame,
                    lanes,
                    crossing_windows,
                    fixed_keepouts,
                    via_keepout,
                    max_changes_per_lane,
                    global_allowed_layer_mask,
                    max_crossing_states,
                    max_layer_states,
                    max_backbones,
                    parse_err,
                    ..
                } => {
                    let result = if let Some(err) = parse_err {
                        Err(err)
                    } else if let Some(fr) = bus_frame {
                        plan_bus_layers_and_vias(&BusPlanRequest {
                            lanes,
                            available_layers,
                            frame: fr,
                            crossing_windows,
                            fixed_keepouts,
                            transition: LayerTransitionRule {
                                max_changes_per_lane,
                                global_allowed_layer_mask,
                                via_keepout,
                            },
                            max_crossing_states,
                            max_layer_states,
                            max_backbone_candidates: max_backbones,
                        })
                        .map_err(|e| format!("{e:?}"))
                    } else {
                        Err("missing FRAME in BUS_PLAN".to_string())
                    };
                    match result {
                        Ok(plan) => {
                            let obj_val = plan.objective.physical_barrels
                                + 5 * plan.objective.over_two_via_charge
                                + plan.objective.soft_cut_charge;
                            let _ = writeln!(
                                out,
                                "OK_BUS_PLAN {} {} {} {} {} {} {} {} {}",
                                plan.lanes.len(),
                                plan.crossings.len(),
                                plan.objective.layer_changes,
                                plan.objective.physical_barrels,
                                plan.objective.lower_bound_vias,
                                obj_val,
                                plan.stats.crossing_states,
                                plan.stats.layer_states,
                                if plan.optimality_proved { 1 } else { 0 }
                            );
                            for (si, &er) in plan.permutation.iter().enumerate() {
                                let _ = writeln!(out, "PERM\t{si}\t{er}");
                            }
                            for &bi in &plan.planar_backbone {
                                if let Some(l) = plan.lanes.get(bi) {
                                    let _ = writeln!(out, "BACKBONE\t{}", sanitize_field(&l.lane_id));
                                }
                            }
                            for l in &plan.lanes {
                                let _ = writeln!(
                                    out,
                                    "LANE_PLAN\t{}\t{}\t{}\t{}\t{}",
                                    sanitize_field(&l.lane_id),
                                    if l.backbone { 1 } else { 0 },
                                    l.allowed_layer_mask,
                                    l.runs.len(),
                                    l.via_indices.len()
                                );
                                for (ord, r) in l.runs.iter().enumerate() {
                                    let _ = writeln!(
                                        out,
                                        "RUN\t{}\t{}\t{}\t{}\t{}\t{}",
                                        sanitize_field(&l.lane_id),
                                        ord,
                                        r.u_lo_nm,
                                        r.u_hi_nm,
                                        r.offset_nm,
                                        r.layer
                                    );
                                }
                            }
                            for c in &plan.crossings {
                                let _ = writeln!(
                                    out,
                                    "CROSS\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                    c.pair.i,
                                    c.pair.j,
                                    c.u_nm,
                                    c.static_lane,
                                    c.moving_lane,
                                    c.layer_i,
                                    c.layer_j
                                );
                            }
                            for v in &plan.vias {
                                let lid = plan
                                    .lanes
                                    .get(v.lane_index)
                                    .map(|l| l.lane_id.as_str())
                                    .unwrap_or("");
                                let _ = writeln!(
                                    out,
                                    "VIA\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                    sanitize_field(lid),
                                    v.ordinal,
                                    v.u_nm,
                                    v.x_nm,
                                    v.y_nm,
                                    v.from_layer,
                                    v.to_layer,
                                    v.radius_nm,
                                    v.pair_barrel_offset_nm,
                                    if v.hard { 1 } else { 0 }
                                );
                            }
                            for h in bus_plan_default_route_hints(&plan) {
                                match h {
                                    RouteHint3D::PlanCorridor {
                                        connection_id,
                                        layer,
                                        bounds,
                                        hard,
                                        penalty,
                                    } => {
                                        let _ = writeln!(
                                            out,
                                            "PLAN_CORRIDOR\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                            sanitize_field(&connection_id),
                                            layer,
                                            bounds.min_x_nm,
                                            bounds.min_y_nm,
                                            bounds.max_x_nm,
                                            bounds.max_y_nm,
                                            if hard { 1 } else { 0 },
                                            penalty
                                        );
                                    }
                                    RouteHint3D::LayerMask {
                                        connection_id,
                                        u_lo_nm,
                                        u_hi_nm,
                                        allowed_mask,
                                        wrong_layer_penalty,
                                    } => {
                                        let _ = writeln!(
                                            out,
                                            "PLAN_MASK\t{}\t{}\t{}\t{}\t{}",
                                            sanitize_field(&connection_id),
                                            u_lo_nm,
                                            u_hi_nm,
                                            allowed_mask,
                                            wrong_layer_penalty
                                        );
                                    }
                                    RouteHint3D::ViaCorridor {
                                        connection_id,
                                        ordinal,
                                        x_nm,
                                        y_nm,
                                        from_layer,
                                        to_layer,
                                        radius_nm,
                                        hard,
                                    } => {
                                        let _ = writeln!(
                                            out,
                                            "PLAN_VIA\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                                            sanitize_field(&connection_id),
                                            ordinal,
                                            x_nm,
                                            y_nm,
                                            from_layer,
                                            to_layer,
                                            radius_nm,
                                            if hard { 1 } else { 0 }
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            let _ = writeln!(out, "END");
                        }
                        Err(msg) => {
                            let _ = writeln!(out, "ERR {}\nEND", sanitize_field(&msg));
                        }
                    }
                    let _ = out.flush();
                }
                ActiveFrame::TuneBus {
                    group_name,
                    inter_lane_clearance_nm,
                    obstacle_clearance_nm,
                    max_candidates_per_lane,
                    stackup,
                    target,
                    regions,
                    lanes,
                    parse_err,
                } => {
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
                    let _ = out.flush();
                }
                ActiveFrame::MnaSim(builder) => {
                    builder.execute_and_write(out);
                    let _ = out.flush();
                }
                ActiveFrame::SiPiAudit(builder) => {
                    builder.execute_and_write(out);
                    let _ = out.flush();
                }
            }
            continue;
        }

        // Frame openers
        if matches!(frame, ActiveFrame::None) {
            let mut tokens = trimmed.splitn(2, ' ');
            let tag = tokens.next().unwrap_or("");
            let rest = tokens.next().unwrap_or("");
            if tag == "PROBLEM" {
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
                frame = ActiveFrame::Problem {
                    gap_nm,
                    grid_nm,
                    max_reach_nm,
                    usable: None,
                    anchor: None,
                    obstacles: Vec::new(),
                    parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "ROUTE3D" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64, i64, i64, i64, bool, Vec<i32>), String> {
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
                    Ok((
                        grid_nm,
                        track_width_nm,
                        clearance_nm,
                        via_hole_nm,
                        via_diameter_nm,
                        allow_vias,
                        layers,
                    ))
                })();
                let (grid_nm, track_width_nm, clearance_nm, via_hole_nm, via_diameter_nm, allow_vias, layers) =
                    match parsed {
                        Ok(v) => v,
                        Err(e) => {
                            parse_err = Some(e);
                            (50_800, 150_000, 150_000, 250_000, 450_000, true, vec![1, 2])
                        }
                    };
                frame = ActiveFrame::Route3D {
                    grid_nm,
                    track_width_nm,
                    clearance_nm,
                    via_hole_nm,
                    via_diameter_nm,
                    allow_vias,
                    layers,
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
                };
                continue;
            }
            if tag == "RELAXED" {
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
                frame = ActiveFrame::Relaxed {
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
                };
                continue;
            }
            if tag == "CLEARANCE" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64), String> {
                    Ok((
                        parse_i64(it.next(), "gap_nm")?,
                        parse_i64(it.next(), "grid_nm")?,
                    ))
                })();
                let (gap_nm, grid_nm) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        parse_err = Some(e);
                        (300_000, 50_800)
                    }
                };
                frame = ActiveFrame::Clearance {
                    gap_nm,
                    grid_nm,
                    usable: None,
                    fixed: Vec::new(),
                    obstacles: Vec::new(),
                    parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "GNN_INFER" {
                let top_k = rest
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(5)
                    .min(20);
                frame = ActiveFrame::GnnInfer {
                    top_k,
                    onnx_path: None,
                    templates_jsonl_path: None,
                    template_index_path: None,
                    node_feats: Vec::new(),
                    edges: Vec::new(),
                    pairs: Vec::new(),
                    parse_err: None,
                };
                continue;
            }
            if tag == "TUNE_SINGLE" || tag == "TUNE_DIFF" {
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
                frame = if tag == "TUNE_SINGLE" {
                    ActiveFrame::TuneSingle {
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
                    }
                } else {
                    ActiveFrame::TuneDiff {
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
                    }
                };
                continue;
            }
            if tag == "BUS_PLAN" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64, i64, i64, i64, i64, i64, usize, usize, usize, i64, i64), String> {
                    let _ver = parse_i32(it.next(), "version")?;
                    let grid_nm = parse_i64(it.next(), "grid_nm")?;
                    let pitch_nm = parse_i64(it.next(), "pitch_nm")?;
                    let lane_width_nm = parse_i64(it.next(), "lane_width_nm")?;
                    let clearance_nm = parse_i64(it.next(), "clearance_nm")?;
                    let via_diameter_nm = parse_i64(it.next(), "via_diameter_nm")?;
                    let via_hole_nm = parse_i64(it.next(), "via_hole_nm")?;
                    let via_gap_nm = parse_i64(it.next(), "via_gap_nm")?;
                    let max_c = parse_i64(it.next(), "max_crossing_states")?.clamp(1, 500_000) as usize;
                    let max_l = parse_i64(it.next(), "max_layer_states")?.clamp(1, 500_000) as usize;
                    let max_b = parse_i64(it.next(), "max_backbones")?.clamp(1, 1024) as usize;
                    let router_grid_nm = match it.next() {
                        Some(tok) => parse_i64(Some(tok), "router_grid_nm")?,
                        None => 25_000,
                    };
                    let same_lane_via_gap_nm = match it.next() {
                        Some(tok) => parse_i64(Some(tok), "same_lane_via_gap_nm")?,
                        None => 650_000,
                    };
                    Ok((
                        grid_nm,
                        pitch_nm,
                        lane_width_nm,
                        clearance_nm,
                        via_diameter_nm,
                        via_hole_nm,
                        via_gap_nm,
                        max_c,
                        max_l,
                        max_b,
                        router_grid_nm,
                        same_lane_via_gap_nm,
                    ))
                })();
                let (
                    grid_nm,
                    pitch_nm,
                    lane_width_nm,
                    clearance_nm,
                    via_diameter_nm,
                    via_hole_nm,
                    via_gap_nm,
                    max_crossing_states,
                    max_layer_states,
                    max_backbones,
                    router_grid_nm,
                    same_lane_via_gap_nm,
                ) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        parse_err = Some(e);
                        (50_400, 252_000, 127_000, 105_000, 250_000, 150_000, 380_000, 10_000, 50_000, 16, 25_000, 650_000)
                    }
                };
                frame = ActiveFrame::BusPlan {
                    grid_nm,
                    router_grid_nm,
                    pitch_nm,
                    lane_width_nm,
                    clearance_nm,
                    via_diameter_nm,
                    via_hole_nm,
                    via_gap_nm,
                    same_lane_via_gap_nm,
                    max_crossing_states,
                    max_layer_states,
                    max_backbones,
                    available_layers: Vec::new(),
                    frame: None,
                    lanes: Vec::new(),
                    crossing_windows: Vec::new(),
                    fixed_keepouts: Vec::new(),
                    via_keepout: Vec::new(),
                    max_changes_per_lane: 3,
                    global_allowed_layer_mask: 0,
                    parse_err,
                };
                continue;
            }
            if tag == "MNA_SIM" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(MnaSimMode, f64, f64, usize), String> {
                    let mode = match it.next().ok_or_else(|| "missing MNA_SIM mode".to_string())? {
                        "SPARAM2" => MnaSimMode::SParam2,
                        "PDN_Z11" => MnaSimMode::PdnZ11,
                        "TIAN_AC" => MnaSimMode::TianAc,
                        "TRAN" => MnaSimMode::Tran,
                        other => return Err(format!("unknown MNA_SIM mode: {other}")),
                    };
                    let p1 = parse_f64_fin(it.next(), "mna.p1")?;
                    let p2 = parse_f64_fin(it.next(), "mna.p2")?;
                    let p3 = parse_i64(it.next(), "mna.p3")?;
                    if it.next().is_some() {
                        return Err("unexpected trailing tokens in MNA_SIM header".to_string());
                    }
                    const MAX_MNA_P3: i64 = 200_000;
                    if !(1..=MAX_MNA_P3).contains(&p3) {
                        return Err(format!(
                            "mna.p3 must be within 1..={MAX_MNA_P3}, got {p3}"
                        ));
                    }
                    Ok((mode, p1, p2, p3 as usize))
                })();
                let (mode, p1, p2, p3) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        parse_err = Some(e);
                        (MnaSimMode::SParam2, 1e6, 10e6, 10)
                    }
                };
                frame = ActiveFrame::MnaSim(MnaSimBuilder::new(mode, p1, p2, p3, parse_err));
                continue;
            }
            if tag == "SIPI_AUDIT" {
                let cols: Vec<&str> = rest.split('\t').collect();
                let mode_str = cols.first().copied().unwrap_or("").trim();
                let mut builder = match mode_str {
                    "DECOUPLE_LOOP" => {
                        let mut b = SiPiAuditBuilder::new(
                            SiPiAuditMode::DecoupleLoop,
                            cols.get(1).copied().unwrap_or("R2").to_string(),
                            None,
                        );
                        if cols.len() < 7 {
                            b.parse_err = Some("SIPI_AUDIT DECOUPLE_LOOP requires 7 tab fields".to_string());
                        } else {
                            b.ic_ref = cols[2].to_string();
                            b.cap_ref = cols[3].to_string();
                            match parse_f64_fin(Some(cols[4]), "max_loop_area_mm2") {
                                Ok(v) => b.max_loop_area_mm2 = v,
                                Err(e) => b.parse_err = Some(e),
                            }
                            b.has_ref_plane = cols[5] == "1";
                            b.has_return_copper = cols[6] == "1";
                        }
                        b
                    }
                    "DIFF_PAIR" => {
                        let mut b = SiPiAuditBuilder::new(
                            SiPiAuditMode::DiffPair,
                            cols.get(1).copied().unwrap_or("R3").to_string(),
                            None,
                        );
                        if cols.len() < 11 {
                            b.parse_err = Some("SIPI_AUDIT DIFF_PAIR requires 11 tab fields".to_string());
                        } else {
                            b.pair_name = cols[2].to_string();
                            let parsed = (|| -> Result<(), String> {
                                b.max_skew_mm = parse_f64_fin(Some(cols[3]), "max_skew_mm")?;
                                b.min_edge_gap_mm = parse_f64_fin(Some(cols[4]), "min_edge_gap_mm")?;
                                b.max_edge_gap_mm = parse_f64_fin(Some(cols[5]), "max_edge_gap_mm")?;
                                b.min_parallel_ratio = parse_f64_fin(Some(cols[6]), "min_parallel_ratio")?;
                                b.cos_angle_min = parse_f64_fin(Some(cols[7]), "cos_angle_min")?;
                                let unc = parse_f64_fin(Some(cols[8]), "max_uncoupled_span_mm")?;
                                b.max_uncoupled_span_mm = if unc >= 0.0 { Some(unc) } else { None };
                                b.pos_via_height_nm = parse_i64(Some(cols[9]), "pos_via_height_nm")?;
                                b.neg_via_height_nm = parse_i64(Some(cols[10]), "neg_via_height_nm")?;
                                Ok(())
                            })();
                            if let Err(e) = parsed {
                                b.parse_err = Some(e);
                            }
                        }
                        b
                    }
                    "CRYSTAL_GUARD" => {
                        let mut b = SiPiAuditBuilder::new(
                            SiPiAuditMode::CrystalGuard,
                            cols.get(1).copied().unwrap_or("R4").to_string(),
                            None,
                        );
                        if cols.len() < 8 {
                            b.parse_err = Some("SIPI_AUDIT CRYSTAL_GUARD requires 8 tab fields".to_string());
                        } else {
                            b.crystal_ref = cols[2].to_string();
                            let parsed = (|| -> Result<(), String> {
                                b.sensitive_layer = parse_i32(Some(cols[3]), "sensitive_layer")?;
                                b.keepout_clearance_mm = parse_f64_fin(Some(cols[4]), "keepout_clearance_mm")?;
                                b.require_ring = cols[5] == "1";
                                b.ring_gnd = cols[6] == "1";
                                b.max_via_spacing_mm = parse_f64_fin(Some(cols[7]), "max_via_spacing_mm")?;
                                Ok(())
                            })();
                            if let Err(e) = parsed {
                                b.parse_err = Some(e);
                            }
                        }
                        b
                    }
                    "MISSING_COMP" => SiPiAuditBuilder::new(
                        SiPiAuditMode::MissingComp,
                        cols.get(1).copied().unwrap_or("R5").to_string(),
                        None,
                    ),
                    "REF_RETURN" => {
                        let mut b = SiPiAuditBuilder::new(
                            SiPiAuditMode::RefReturn,
                            cols.get(1).copied().unwrap_or("R7").to_string(),
                            None,
                        );
                        if cols.len() < 6 {
                            b.parse_err = Some("SIPI_AUDIT REF_RETURN requires 6 tab fields".to_string());
                        } else {
                            let parsed = (|| -> Result<(), String> {
                                b.min_void_clearance_mm = parse_f64_fin(Some(cols[2]), "min_void_clearance_mm")?;
                                b.min_plane_edge_mm = parse_f64_fin(Some(cols[3]), "min_plane_edge_mm")?;
                                b.max_return_via_dist_mm = parse_f64_fin(Some(cols[4]), "max_return_via_dist_mm")?;
                                let stub = parse_f64_fin(Some(cols[5]), "max_via_stub_mm")?;
                                b.max_via_stub_mm = if stub >= 0.0 { Some(stub) } else { None };
                                Ok(())
                            })();
                            if let Err(e) = parsed {
                                b.parse_err = Some(e);
                            }
                        }
                        b
                    }
                    "THERMAL_PAD" => {
                        let mut b = SiPiAuditBuilder::new(
                            SiPiAuditMode::ThermalPad,
                            cols.get(1).copied().unwrap_or("R8").to_string(),
                            None,
                        );
                        if cols.len() < 10 {
                            b.parse_err = Some("SIPI_AUDIT THERMAL_PAD requires 10 tab fields".to_string());
                        } else {
                            let parsed = (|| -> Result<(), String> {
                                b.epad_bounds = BoundsNm {
                                    min_x_nm: parse_i64(Some(cols[2]), "epad.min_x")?,
                                    min_y_nm: parse_i64(Some(cols[3]), "epad.min_y")?,
                                    max_x_nm: parse_i64(Some(cols[4]), "epad.max_x")?,
                                    max_y_nm: parse_i64(Some(cols[5]), "epad.max_y")?,
                                };
                                b.min_in_pad_vias = parse_i64(Some(cols[6]), "min_in_pad_vias")?.max(0) as usize;
                                b.min_density_per_mm2 = parse_f64_fin(Some(cols[7]), "min_density_per_mm2")?;
                                b.max_coverage_radius_mm = parse_f64_fin(Some(cols[8]), "max_coverage_radius_mm")?;
                                b.require_solid_connection = cols[9] == "1";
                                Ok(())
                            })();
                            if let Err(e) = parsed {
                                b.parse_err = Some(e);
                            }
                        }
                        b
                    }
                    other => SiPiAuditBuilder::new(
                        SiPiAuditMode::DecoupleLoop,
                        "ERR".to_string(),
                        Some(format!("unknown SIPI_AUDIT mode: {other}")),
                    ),
                };
                if builder.rule_id.trim().is_empty() && builder.parse_err.is_none() {
                    builder.parse_err = Some("empty SIPI_AUDIT rule_id".to_string());
                }
                frame = ActiveFrame::SiPiAudit(builder);
                continue;
            }
            if tag == "TUNE_BUS" {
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
                frame = ActiveFrame::TuneBus {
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
                };
                continue;
            }
            if tag == "BUS_DIAG" {
                let mut parse_err = None;
                let mut layers = Vec::new();
                for tok in rest.trim().split(',') {
                    if !tok.is_empty() {
                        match parse_i32(Some(tok), "bus.layer") {
                            Ok(l) => layers.push(l),
                            Err(e) => {
                                parse_err = Some(e);
                                break;
                            }
                        }
                    }
                }
                frame = ActiveFrame::BusDiag {
                    layers,
                    lanes: Vec::new(),
                    parse_err,
                };
                continue;
            }
            if tag == "LEGALIZE" {
                let mut it = rest.split_whitespace();
                let mut parse_err = None;
                let parsed = (|| -> Result<(i64, i64, i64, i64, i64, i64, i64, i64, usize, usize), String> {
                    Ok((
                        parse_i64(it.next(), "edge_clearance_nm")?.max(0),
                        parse_i64(it.next(), "part_clearance_nm")?.max(0),
                        parse_i64(it.next(), "grid_nm")?,
                        parse_i64(it.next(), "grid_ox_nm")?,
                        parse_i64(it.next(), "grid_oy_nm")?,
                        parse_i64(it.next(), "via_radius_nm")?,
                        parse_i64(it.next(), "via_clearance_nm")?,
                        parse_i64(it.next(), "search_radius_nm")?,
                        parse_i64(it.next(), "max_cands")?.clamp(16, 4096) as usize,
                        parse_i64(it.next(), "max_checks")?.clamp(256, 200_000) as usize,
                    ))
                })();
                let (
                    edge_clearance_nm,
                    part_clearance_nm,
                    grid_nm,
                    grid_ox_nm,
                    grid_oy_nm,
                    via_radius_nm,
                    via_clearance_nm,
                    search_radius_nm,
                    max_candidates_per_part,
                    max_total_checks,
                ) = match parsed {
                    Ok(v) => v,
                    Err(e) => {
                        parse_err = Some(e);
                        (500_000, 300_000, 50_800, 0, 0, 225_000, 150_000, 6_000_000, 512, 40_000)
                    }
                };
                frame = ActiveFrame::Legalize {
                    edge_clearance_nm,
                    part_clearance_nm,
                    grid_nm,
                    grid_origin: PointNm {
                        x_nm: grid_ox_nm,
                        y_nm: grid_oy_nm,
                    },
                    via_radius_nm,
                    via_clearance_nm,
                    search_radius_nm,
                    max_candidates_per_part,
                    max_total_checks,
                    usable: None,
                    outer_polygon: Vec::new(),
                    holes: Vec::new(),
                    obstacles: Vec::new(),
                    parts: Vec::new(),
                    parse_err,
                };
                continue;
            }
            continue;
        }

        // Frame body lines
        match &mut frame {
            ActiveFrame::None => {}
            ActiveFrame::Problem {
                usable,
                anchor,
                obstacles,
                parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::Route3D {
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
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::Relaxed {
                usable,
                anchor,
                obstacles,
                exit_pins,
                parts,
                pairs,
                chains,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::Clearance {
                usable,
                fixed,
                obstacles,
                parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("USABLE ") {
                    match parse_box(trimmed["USABLE ".len()..].split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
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
                        "FIXED" => {
                            let parsed = (|| -> Result<AuditFixed, String> {
                                if cols.len() < 6 {
                                    return Err("FIXED requires 6 tab columns".to_string());
                                }
                                Ok(AuditFixed {
                                    label: cols[1].to_string(),
                                    bounds: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[2]), "fixed.min_x")?,
                                        min_y_nm: parse_i64(Some(cols[3]), "fixed.min_y")?,
                                        max_x_nm: parse_i64(Some(cols[4]), "fixed.max_x")?,
                                        max_y_nm: parse_i64(Some(cols[5]), "fixed.max_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(f) => fixed.push(f),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        "APART" => {
                            let parsed = (|| -> Result<AuditPart, String> {
                                if cols.len() < 10 {
                                    return Err("APART requires 10 tab columns".to_string());
                                }
                                Ok(AuditPart {
                                    ref_name: cols[1].to_string(),
                                    envelope: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[2]), "apart.emin_x")?,
                                        min_y_nm: parse_i64(Some(cols[3]), "apart.emin_y")?,
                                        max_x_nm: parse_i64(Some(cols[4]), "apart.emax_x")?,
                                        max_y_nm: parse_i64(Some(cols[5]), "apart.emax_y")?,
                                    },
                                    solid: BoundsNm {
                                        min_x_nm: parse_i64(Some(cols[6]), "apart.smin_x")?,
                                        min_y_nm: parse_i64(Some(cols[7]), "apart.smin_y")?,
                                        max_x_nm: parse_i64(Some(cols[8]), "apart.smax_x")?,
                                        max_y_nm: parse_i64(Some(cols[9]), "apart.smax_y")?,
                                    },
                                })
                            })();
                            match parsed {
                                Ok(p) => parts.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                        other => *parse_err = Some(format!("unknown CLEARANCE directive: {other}")),
                    }
                }
            }
            ActiveFrame::GnnInfer {
                onnx_path,
                templates_jsonl_path,
                template_index_path,
                node_feats,
                edges,
                pairs,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                let cols: Vec<&str> = line.trim_end_matches(['\r', '\n']).split('\t').collect();
                match cols.first().copied().unwrap_or("") {
                    "GMODEL" => {
                        if cols.len() < 2 || cols[1].trim().is_empty() {
                            *parse_err = Some("GMODEL requires onnx path".to_string());
                        } else {
                            *onnx_path = Some(PathBuf::from(cols[1].trim()));
                            *templates_jsonl_path = cols
                                .get(2)
                                .map(|s| s.trim())
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from);
                            *template_index_path = cols
                                .get(3)
                                .map(|s| s.trim())
                                .filter(|s| !s.is_empty())
                                .map(PathBuf::from);
                        }
                    }
                    "GNODE" => {
                        if cols.len() < 1 + NODE_FEAT_DIM {
                            *parse_err = Some(format!(
                                "GNODE requires {} float columns",
                                NODE_FEAT_DIM
                            ));
                        } else {
                            let mut row = [0.0f32; NODE_FEAT_DIM];
                            let mut ok = true;
                            for i in 0..NODE_FEAT_DIM {
                                match parse_f32(Some(cols[1 + i]), "gnode") {
                                    Ok(v) => row[i] = v,
                                    Err(e) => {
                                        *parse_err = Some(e);
                                        ok = false;
                                        break;
                                    }
                                }
                            }
                            if ok {
                                node_feats.push(row);
                            }
                        }
                    }
                    "GEDGE" => {
                        let parsed = (|| -> Result<(usize, usize, usize), String> {
                            if cols.len() < 4 {
                                return Err("GEDGE requires 4 tab columns".to_string());
                            }
                            let rel = parse_i32(Some(cols[1]), "gedge.rel")?;
                            let u = parse_i32(Some(cols[2]), "gedge.u")?;
                            let v = parse_i32(Some(cols[3]), "gedge.v")?;
                            if rel < 0 || u < 0 || v < 0 {
                                return Err("GEDGE indices must be non-negative".to_string());
                            }
                            Ok((rel as usize, u as usize, v as usize))
                        })();
                        match parsed {
                            Ok(e) => edges.push(e),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "GPAIR" => {
                        if cols.len() < 4 + PAIR_FEAT_DIM {
                            *parse_err = Some(format!(
                                "GPAIR requires 3 indices + at least {} float columns",
                                PAIR_FEAT_DIM
                            ));
                        } else {
                            let parsed = (|| -> Result<GnnPairInput, String> {
                                let passive_idx = parse_i64(Some(cols[1]), "gpair.p")?;
                                let ic_idx = parse_i64(Some(cols[2]), "gpair.ic")?;
                                let net_idx = parse_i64(Some(cols[3]), "gpair.net")?;
                                let feat_len = cols.len() - 4;
                                let mut feats = Vec::with_capacity(feat_len);
                                for i in 0..feat_len {
                                    feats.push(parse_f32(Some(cols[4 + i]), "gpair.f")?);
                                }
                                Ok(GnnPairInput {
                                    passive_idx,
                                    ic_idx,
                                    net_idx,
                                    feats,
                                })
                            })();
                            match parsed {
                                Ok(p) => pairs.push(p),
                                Err(e) => *parse_err = Some(e),
                            }
                        }
                    }
                    other => *parse_err = Some(format!("unknown GNN_INFER directive: {other}")),
                }
            }
            ActiveFrame::TuneSingle {
                zone_bounds,
                span,
                obstacles,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::TuneDiff {
                zone_bounds,
                pair,
                limits,
                obstacles,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::BusDiag { lanes, parse_err, .. } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("LANE\t") {
                    let cols: Vec<&str> = trimmed.split('\t').collect();
                    let parsed = (|| -> Result<BusLane, String> {
                        if cols.len() < 10 {
                            return Err("LANE requires 10 tab columns".to_string());
                        }
                        let sr = parse_i64(Some(cols[3]), "start_rank")?;
                        let er = parse_i64(Some(cols[4]), "end_rank")?;
                        if sr < 0 || er < 0 {
                            return Err("rank must be non-negative".to_string());
                        }
                        Ok(BusLane {
                            id: cols[1].to_string(),
                            net: cols[2].to_string(),
                            start_rank: sr as usize,
                            end_rank: er as usize,
                            start_layer: parse_i32(Some(cols[5]), "start_layer")?,
                            end_layer: parse_i32(Some(cols[6]), "end_layer")?,
                            is_diff_pair: parse_i32(Some(cols[7]), "is_diff")? != 0,
                            start_polarity_cw: parse_i32(Some(cols[8]), "start_cw")? != 0,
                            end_polarity_cw: parse_i32(Some(cols[9]), "end_cw")? != 0,
                        })
                    })();
                    match parsed {
                        Ok(l) => lanes.push(l),
                        Err(e) => *parse_err = Some(e),
                    }
                } else {
                    *parse_err = Some(format!("unknown BUS_DIAG directive: {trimmed}"));
                }
            }
            ActiveFrame::Legalize {
                usable,
                outer_polygon,
                holes,
                obstacles,
                parts,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                if trimmed.starts_with("USABLE ") {
                    match parse_box(trimmed[7..].split_whitespace(), "USABLE") {
                        Ok(b) => *usable = Some(b),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("BPOLY\t") || trimmed.starts_with("BHOLE\t") {
                    const MAX_POLY_VERTS: usize = 2048;
                    const MAX_POLY_HOLES: usize = 128;
                    const MAX_ABS_COORD_NM: i64 = 1_000_000_000_000_000;
                    let is_hole = trimmed.starts_with("BHOLE\t");
                    let cols: Vec<&str> = trimmed.split('\t').skip(1).collect();
                    if cols.len() < 6 || cols.len() % 2 != 0 {
                        *parse_err = Some("BPOLY/BHOLE requires >= 3 coordinate pairs".to_string());
                    } else if cols.len() / 2 > MAX_POLY_VERTS {
                        *parse_err = Some(format!(
                            "BPOLY/BHOLE vertex count {} exceeds limit {}",
                            cols.len() / 2,
                            MAX_POLY_VERTS
                        ));
                    } else if !is_hole && !outer_polygon.is_empty() {
                        *parse_err = Some("duplicate BPOLY directive in LEGALIZE frame".to_string());
                    } else if is_hole && holes.len() >= MAX_POLY_HOLES {
                        *parse_err = Some(format!("BHOLE count exceeds limit {}", MAX_POLY_HOLES));
                    } else {
                        let mut pts: Vec<PointNm> = Vec::with_capacity(cols.len() / 2);
                        let mut bad = None;
                        for pair in cols.chunks(2) {
                            match (parse_i64(Some(pair[0]), "poly.x"), parse_i64(Some(pair[1]), "poly.y")) {
                                (Ok(x_nm), Ok(y_nm)) => {
                                    if x_nm.abs() > MAX_ABS_COORD_NM || y_nm.abs() > MAX_ABS_COORD_NM {
                                        bad = Some(format!(
                                            "BPOLY/BHOLE coordinate ({}, {}) exceeds safe range",
                                            x_nm, y_nm
                                        ));
                                        break;
                                    }
                                    pts.push(PointNm { x_nm, y_nm });
                                }
                                (Err(e), _) | (_, Err(e)) => {
                                    bad = Some(e);
                                    break;
                                }
                            }
                        }
                        if let Some(e) = bad {
                            *parse_err = Some(e);
                        } else if is_hole {
                            holes.push(pts);
                        } else {
                            *outer_polygon = pts;
                        }
                    }
                } else if trimmed.starts_with("LOBS\t") {
                    let cols: Vec<&str> = trimmed.split('\t').collect();
                    let parsed = (|| -> Result<FixedObstacleV2, String> {
                        if cols.len() < 8 {
                            return Err("LOBS requires 8 tab columns".to_string());
                        }
                        Ok(FixedObstacleV2 {
                            id: cols[1].to_string(),
                            bounds: BoundsNm {
                                min_x_nm: parse_i64(Some(cols[2]), "obs.min_x")?,
                                min_y_nm: parse_i64(Some(cols[3]), "obs.min_y")?,
                                max_x_nm: parse_i64(Some(cols[4]), "obs.max_x")?,
                                max_y_nm: parse_i64(Some(cols[5]), "obs.max_y")?,
                            },
                            layer_mask: parse_i32(Some(cols[6]), "obs.layer_mask")?.clamp(0, 255) as u8,
                            blocks_via: parse_i32(Some(cols[7]), "obs.blocks_via")? != 0,
                        })
                    })();
                    match parsed {
                        Ok(o) => obstacles.push(o),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("LPART\t") {
                    let cols: Vec<&str> = trimmed.split('\t').collect();
                    let parsed = (|| -> Result<PartV2, String> {
                        if cols.len() < 18 {
                            return Err("LPART requires 18 tab columns".to_string());
                        }
                        let tpad = if cols[13].is_empty() || cols[13] == "-" {
                            None
                        } else {
                            Some(cols[13].to_string())
                        };
                        let tpt = if cols[14].is_empty()
                            || cols[14] == "-"
                            || cols[15].is_empty()
                            || cols[15] == "-"
                        {
                            None
                        } else {
                            Some(PointNm {
                                x_nm: parse_i64(Some(cols[14]), "part.target_ax")?,
                                y_nm: parse_i64(Some(cols[15]), "part.target_ay")?,
                            })
                        };
                        let max_reach = if cols[17].is_empty() || cols[17] == "-" {
                            None
                        } else {
                            Some(parse_i64(Some(cols[17]), "part.max_reach")?)
                        };
                        Ok(PartV2 {
                            id: cols[1].to_string(),
                            proposed_origin: PointNm {
                                x_nm: parse_i64(Some(cols[2]), "part.ox")?,
                                y_nm: parse_i64(Some(cols[3]), "part.oy")?,
                            },
                            proposed_pose: parse_i32(Some(cols[4]), "part.pose")?.clamp(0, 7) as u8,
                            legal_pose_mask: parse_i32(Some(cols[5]), "part.mask")?.clamp(0, 255) as u8,
                            locked: parse_i32(Some(cols[6]), "part.locked")? != 0,
                            is_through_hole: parse_i32(Some(cols[7]), "part.th")? != 0,
                            local_courtyard: BoundsNm {
                                min_x_nm: parse_i64(Some(cols[8]), "part.lc_min_x")?,
                                min_y_nm: parse_i64(Some(cols[9]), "part.lc_min_y")?,
                                max_x_nm: parse_i64(Some(cols[10]), "part.lc_max_x")?,
                                max_y_nm: parse_i64(Some(cols[11]), "part.lc_max_y")?,
                            },
                            pads: Vec::new(),
                            target_pad_id: tpad,
                            target_anchor_pt: tpt,
                            target_anchor_layer: parse_i32(Some(cols[16]), "part.target_layer")?.clamp(0, 255) as u8,
                            max_target_reach_nm: max_reach,
                            allow_bottom_flip: parse_i32(Some(cols[12]), "part.allow_bot")? != 0,
                        })
                    })();
                    match parsed {
                        Ok(p) => parts.push(p),
                        Err(e) => *parse_err = Some(e),
                    }
                } else if trimmed.starts_with("LPAD\t") {
                    let cols: Vec<&str> = trimmed.split('\t').collect();
                    let parsed = (|| -> Result<(String, LocalPad), String> {
                        if cols.len() < 7 {
                            return Err("LPAD requires 7 tab columns".to_string());
                        }
                        Ok((
                            cols[1].to_string(),
                            LocalPad {
                                pad_id: cols[2].to_string(),
                                net: cols[3].to_string(),
                                offset: PointNm {
                                    x_nm: parse_i64(Some(cols[4]), "pad.off_x")?,
                                    y_nm: parse_i64(Some(cols[5]), "pad.off_y")?,
                                },
                                is_through_hole: parse_i32(Some(cols[6]), "pad.th")? != 0,
                            },
                        ))
                    })();
                    match parsed {
                        Ok((part_id, pad)) => {
                            if let Some(p) = parts.iter_mut().rev().find(|p| p.id == part_id) {
                                p.pads.push(pad);
                            }
                        }
                        Err(e) => *parse_err = Some(e),
                    }
                } else {
                    *parse_err = Some(format!("unknown LEGALIZE directive: {trimmed}"));
                }
            }
            ActiveFrame::BusPlan {
                grid_nm,
                router_grid_nm,
                pitch_nm,
                lane_width_nm,
                clearance_nm,
                via_diameter_nm,
                via_hole_nm,
                via_gap_nm,
                same_lane_via_gap_nm,
                available_layers,
                frame: bus_frame,
                lanes,
                crossing_windows,
                fixed_keepouts,
                via_keepout,
                max_changes_per_lane,
                global_allowed_layer_mask,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
                }
                let cols: Vec<&str> = trimmed.split('\t').collect();
                match cols[0] {
                    "LAYERS" => {
                        if cols.len() < 2 {
                            *parse_err = Some("LAYERS requires 2 tab columns".to_string());
                        } else {
                            available_layers.clear();
                            for tok in cols[1].split(',') {
                                if !tok.is_empty() {
                                    match parse_i32(Some(tok), "layers.id") {
                                        Ok(l) => available_layers.push(l),
                                        Err(e) => {
                                            *parse_err = Some(e);
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "FRAME" => {
                        let parsed = (|| -> Result<BusFrameSpec, String> {
                            if cols.len() < 12 {
                                return Err("FRAME requires 12 tab columns".to_string());
                            }
                            Ok(BusFrameSpec {
                                origin: PointNm {
                                    x_nm: parse_i64(Some(cols[1]), "frame.ox")?,
                                    y_nm: parse_i64(Some(cols[2]), "frame.oy")?,
                                },
                                axis: AxisQ30 {
                                    dir_x_q30: parse_i64(Some(cols[3]), "frame.dx")?,
                                    dir_y_q30: parse_i64(Some(cols[4]), "frame.dy")?,
                                    normal_x_q30: parse_i64(Some(cols[5]), "frame.nx")?,
                                    normal_y_q30: parse_i64(Some(cols[6]), "frame.ny")?,
                                },
                                u_min_nm: parse_i64(Some(cols[7]), "frame.u_min")?,
                                u_max_nm: parse_i64(Some(cols[8]), "frame.u_max")?,
                                grid_nm: *grid_nm,
                                router_grid_nm: *router_grid_nm,
                                lane_pitch_nm: *pitch_nm,
                                lane_width_nm: *lane_width_nm,
                                clearance_nm: *clearance_nm,
                                pair_pitch_nm: parse_i64(Some(cols[11]), "frame.pair_pitch")?,
                                via_diameter_nm: *via_diameter_nm,
                                via_hole_nm: *via_hole_nm,
                                via_center_gap_nm: *via_gap_nm,
                                same_lane_via_gap_nm: *same_lane_via_gap_nm,
                                source_escape_band_nm: parse_i64(Some(cols[9]), "frame.src_band")?,
                                destination_end_margin_nm: parse_i64(Some(cols[10]), "frame.dst_margin")?,
                            })
                        })();
                        match parsed {
                            Ok(f) => *bus_frame = Some(f),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "LANE" => {
                        let parsed = (|| -> Result<BusPlanLane, String> {
                            if cols.len() < 10 {
                                return Err("LANE requires 10..11 tab columns".to_string());
                            }
                            let sr = parse_i64(Some(cols[3]), "lane.start_rank")?;
                            let er = parse_i64(Some(cols[4]), "lane.end_rank")?;
                            if sr < 0 || er < 0 {
                                return Err("lane rank must be non-negative".to_string());
                            }
                            let mask = if cols.len() >= 11 && !cols[10].is_empty() {
                                parse_u64(Some(cols[10]), "lane.allowed_mask")?
                            } else {
                                0
                            };
                            Ok(BusPlanLane {
                                base: BusLane {
                                    id: cols[1].to_string(),
                                    net: cols[2].to_string(),
                                    start_rank: sr as usize,
                                    end_rank: er as usize,
                                    start_layer: parse_i32(Some(cols[5]), "lane.start_layer")?,
                                    end_layer: parse_i32(Some(cols[6]), "lane.end_layer")?,
                                    is_diff_pair: parse_i32(Some(cols[7]), "lane.is_diff")? != 0,
                                    start_polarity_cw: parse_i32(Some(cols[8]), "lane.start_cw")? != 0,
                                    end_polarity_cw: parse_i32(Some(cols[9]), "lane.end_cw")? != 0,
                                },
                                allowed_layer_mask: mask,
                            })
                        })();
                        match parsed {
                            Ok(l) => lanes.push(l),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "WINDOW" => {
                        let parsed = (|| -> Result<CrossingWindowNm, String> {
                            if cols.len() < 5 {
                                return Err("WINDOW requires 5 tab columns".to_string());
                            }
                            let i = parse_i64(Some(cols[1]), "win.i")?;
                            let j = parse_i64(Some(cols[2]), "win.j")?;
                            if i < 0 || j < 0 {
                                return Err("WINDOW indices must be non-negative".to_string());
                            }
                            Ok(CrossingWindowNm {
                                i: i as usize,
                                j: j as usize,
                                u_lo_nm: parse_i64(Some(cols[3]), "win.u_lo")?,
                                u_hi_nm: parse_i64(Some(cols[4]), "win.u_hi")?,
                            })
                        })();
                        match parsed {
                            Ok(w) => crossing_windows.push(w),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "KEEP" => {
                        let parsed = (|| -> Result<(i32, BoundsNm), String> {
                            if cols.len() < 6 {
                                return Err("KEEP requires 6 tab columns".to_string());
                            }
                            Ok((
                                parse_i32(Some(cols[1]), "keep.layer")?,
                                BoundsNm {
                                    min_x_nm: parse_i64(Some(cols[2]), "keep.min_x")?,
                                    min_y_nm: parse_i64(Some(cols[3]), "keep.min_y")?,
                                    max_x_nm: parse_i64(Some(cols[4]), "keep.max_x")?,
                                    max_y_nm: parse_i64(Some(cols[5]), "keep.max_y")?,
                                },
                            ))
                        })();
                        match parsed {
                            Ok(k) => fixed_keepouts.push(k),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "VIA_KEEP" => {
                        let parsed = (|| -> Result<BoundsNm, String> {
                            if cols.len() < 5 {
                                return Err("VIA_KEEP requires 5 tab columns".to_string());
                            }
                            Ok(BoundsNm {
                                min_x_nm: parse_i64(Some(cols[1]), "via_keep.min_x")?,
                                min_y_nm: parse_i64(Some(cols[2]), "via_keep.min_y")?,
                                max_x_nm: parse_i64(Some(cols[3]), "via_keep.max_x")?,
                                max_y_nm: parse_i64(Some(cols[4]), "via_keep.max_y")?,
                            })
                        })();
                        match parsed {
                            Ok(b) => via_keepout.push(b),
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    "VIA_RULE" => {
                        let parsed = (|| -> Result<(usize, u64), String> {
                            if cols.len() < 3 {
                                return Err("VIA_RULE requires 3 tab columns".to_string());
                            }
                            let mc = parse_i64(Some(cols[1]), "via_rule.max_changes")?;
                            if mc < 0 {
                                return Err("max_changes must be non-negative".to_string());
                            }
                            Ok((mc as usize, parse_u64(Some(cols[2]), "via_rule.mask")?))
                        })();
                        match parsed {
                            Ok((mc, mask)) => {
                                *max_changes_per_lane = mc;
                                *global_allowed_layer_mask = mask;
                            }
                            Err(e) => *parse_err = Some(e),
                        }
                    }
                    other => *parse_err = Some(format!("unknown BUS_PLAN directive: {other}")),
                }
            }
            ActiveFrame::TuneBus {
                stackup,
                target,
                regions,
                lanes,
                parse_err,
                ..
            } => {
                if parse_err.is_some() {
                    continue;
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
            ActiveFrame::MnaSim(builder) => {
                if builder.parse_err.is_some() {
                    continue;
                }
                let cols: Vec<&str> = trimmed.split('\t').collect();
                let kind = cols.first().copied().unwrap_or("");
                let parsed: Result<(), String> = (|| match kind {
                    "R" => {
                        if cols.len() != 5 {
                            return Err(format!("R requires exactly 5 tab columns, got {}", cols.len()));
                        }
                        let n1 = builder.intern_node(cols[2])?;
                        let n2 = builder.intern_node(cols[3])?;
                        let ohm = parse_f64_fin(Some(cols[4]), "R.ohm")?;
                        builder.elements.push(Element::Resistor {
                            id: cols[1].to_string(),
                            n_pos: n1,
                            n_neg: n2,
                            resistance_ohm: ohm,
                        });
                        Ok(())
                    }
                    "C" => {
                        if !(5..=8).contains(&cols.len()) {
                            return Err(format!("C requires 5..=8 tab columns, got {}", cols.len()));
                        }
                        let n1 = builder.intern_node(cols[2])?;
                        let n2 = builder.intern_node(cols[3])?;
                        let c_f = parse_f64_fin(Some(cols[4]), "C.farad")?;
                        let v_init = if cols.len() >= 6 && !cols[5].trim().is_empty() {
                            Some(parse_f64_fin(Some(cols[5]), "C.v_init")?)
                        } else {
                            None
                        };
                        let esr = if cols.len() >= 7 && !cols[6].trim().is_empty() {
                            parse_f64_fin(Some(cols[6]), "C.esr")?
                        } else {
                            0.0
                        };
                        let esl = if cols.len() >= 8 && !cols[7].trim().is_empty() {
                            parse_f64_fin(Some(cols[7]), "C.esl")?
                        } else {
                            0.0
                        };
                        builder.elements.push(Element::Capacitor {
                            id: cols[1].to_string(),
                            n_pos: n1,
                            n_neg: n2,
                            capacitance_f: c_f,
                            esr_ohm: esr,
                            esl_h: esl,
                            v_init,
                        });
                        Ok(())
                    }
                    "L" => {
                        if !(5..=7).contains(&cols.len()) {
                            return Err(format!("L requires 5..=7 tab columns, got {}", cols.len()));
                        }
                        let n1 = builder.intern_node(cols[2])?;
                        let n2 = builder.intern_node(cols[3])?;
                        let l_h = parse_f64_fin(Some(cols[4]), "L.henry")?;
                        let r_ser = if cols.len() >= 6 && !cols[5].trim().is_empty() {
                            parse_f64_fin(Some(cols[5]), "L.r_ser")?
                        } else {
                            0.0
                        };
                        let q_fac = if cols.len() >= 7 && !cols[6].trim().is_empty() {
                            parse_f64_fin(Some(cols[6]), "L.q_factor")?
                        } else {
                            0.0
                        };
                        builder.elements.push(Element::Inductor {
                            id: cols[1].to_string(),
                            n_pos: n1,
                            n_neg: n2,
                            inductance_h: l_h,
                            dcr_ohm: r_ser,
                            c_par_f: 0.0,
                            q_factor: q_fac,
                            i_init: None,
                        });
                        Ok(())
                    }
                    "V" => {
                        if cols.len() != 7 {
                            return Err(format!("V requires exactly 7 tab columns, got {}", cols.len()));
                        }
                        let np = builder.intern_node(cols[2])?;
                        let nn = builder.intern_node(cols[3])?;
                        let dc = parse_f64_fin(Some(cols[4]), "V.dc")?;
                        let ac_re = parse_f64_fin(Some(cols[5]), "V.ac_re")?;
                        let ac_im = parse_f64_fin(Some(cols[6]), "V.ac_im")?;
                        builder.elements.push(Element::VoltageSource {
                            id: cols[1].to_string(),
                            n_pos: np,
                            n_neg: nn,
                            dc,
                            ac: Complex64::new(ac_re, ac_im),
                            tran: Waveform::Dc(dc),
                        });
                        Ok(())
                    }
                    "I" => {
                        if cols.len() != 7 {
                            return Err(format!("I requires exactly 7 tab columns, got {}", cols.len()));
                        }
                        let np = builder.intern_node(cols[2])?;
                        let nn = builder.intern_node(cols[3])?;
                        let dc = parse_f64_fin(Some(cols[4]), "I.dc")?;
                        let ac_re = parse_f64_fin(Some(cols[5]), "I.ac_re")?;
                        let ac_im = parse_f64_fin(Some(cols[6]), "I.ac_im")?;
                        builder.elements.push(Element::CurrentSource {
                            id: cols[1].to_string(),
                            n_pos: np,
                            n_neg: nn,
                            dc,
                            ac: Complex64::new(ac_re, ac_im),
                            tran: Waveform::Dc(dc),
                        });
                        Ok(())
                    }
                    "VCCS" => {
                        if cols.len() != 7 {
                            return Err(format!("VCCS requires exactly 7 tab columns, got {}", cols.len()));
                        }
                        let op = builder.intern_node(cols[2])?;
                        let on = builder.intern_node(cols[3])?;
                        let cp = builder.intern_node(cols[4])?;
                        let cn = builder.intern_node(cols[5])?;
                        let gm = parse_f64_fin(Some(cols[6]), "VCCS.gm_s")?;
                        builder.elements.push(Element::Vccs {
                            id: cols[1].to_string(),
                            n_pos: op,
                            n_neg: on,
                            ctrl_pos: cp,
                            ctrl_neg: cn,
                            gm_s: gm,
                        });
                        Ok(())
                    }
                    "VCVS" => {
                        if cols.len() != 7 {
                            return Err(format!("VCVS requires exactly 7 tab columns, got {}", cols.len()));
                        }
                        let op = builder.intern_node(cols[2])?;
                        let on = builder.intern_node(cols[3])?;
                        let cp = builder.intern_node(cols[4])?;
                        let cn = builder.intern_node(cols[5])?;
                        let gain = parse_f64_fin(Some(cols[6]), "VCVS.gain")?;
                        builder.elements.push(Element::Vcvs {
                            id: cols[1].to_string(),
                            n_pos: op,
                            n_neg: on,
                            ctrl_pos: cp,
                            ctrl_neg: cn,
                            gain,
                        });
                        Ok(())
                    }
                    "CCCS" => {
                        if cols.len() != 6 {
                            return Err(format!("CCCS requires exactly 6 tab columns, got {}", cols.len()));
                        }
                        let op = builder.intern_node(cols[2])?;
                        let on = builder.intern_node(cols[3])?;
                        let gain = parse_f64_fin(Some(cols[5]), "CCCS.gain")?;
                        builder.elements.push(Element::Cccs {
                            id: cols[1].to_string(),
                            n_pos: op,
                            n_neg: on,
                            ctrl_elem_id: cols[4].to_string(),
                            gain,
                        });
                        Ok(())
                    }
                    "CCVS" => {
                        if cols.len() != 6 {
                            return Err(format!("CCVS requires exactly 6 tab columns, got {}", cols.len()));
                        }
                        let op = builder.intern_node(cols[2])?;
                        let on = builder.intern_node(cols[3])?;
                        let rm = parse_f64_fin(Some(cols[5]), "CCVS.rm_ohm")?;
                        builder.elements.push(Element::Ccvs {
                            id: cols[1].to_string(),
                            n_pos: op,
                            n_neg: on,
                            ctrl_elem_id: cols[4].to_string(),
                            rm_ohm: rm,
                        });
                        Ok(())
                    }
                    "K" => {
                        if cols.len() != 5 {
                            return Err(format!("K requires exactly 5 tab columns, got {}", cols.len()));
                        }
                        let k = parse_f64_fin(Some(cols[4]), "K.coupling_k")?;
                        builder.elements.push(Element::MutualInductance {
                            id: cols[1].to_string(),
                            l1_id: cols[2].to_string(),
                            l2_id: cols[3].to_string(),
                            coupling_k: k,
                        });
                        Ok(())
                    }
                    "PORT" => {
                        if cols.len() != 5 {
                            return Err(format!("PORT requires exactly 5 tab columns, got {}", cols.len()));
                        }
                        let idx = parse_u32(Some(cols[1]), "PORT.idx")?;
                        let np_name = cols[2].trim().to_string();
                        let nn_name = cols[3].trim().to_string();
                        if np_name.is_empty() || nn_name.is_empty() {
                            return Err("PORT node name must not be empty".to_string());
                        }
                        let z0 = parse_f64_fin(Some(cols[4]), "PORT.z0")?;
                        match idx {
                            1 => {
                                if builder.port1_raw.is_some() {
                                    return Err("duplicate PORT 1 declaration".to_string());
                                }
                                builder.port1_raw = Some((np_name, nn_name, z0));
                            }
                            2 => {
                                if builder.port2_raw.is_some() {
                                    return Err("duplicate PORT 2 declaration".to_string());
                                }
                                builder.port2_raw = Some((np_name, nn_name, z0));
                            }
                            _ => return Err(format!("PORT idx must be 1 or 2, got {idx}")),
                        }
                        Ok(())
                    }
                    "TIAN_PROBE" => {
                        if cols.len() != 3 {
                            return Err(format!(
                                "TIAN_PROBE requires exactly 3 tab columns, got {}",
                                cols.len()
                            ));
                        }
                        if builder.tian_probe_raw.is_some() {
                            return Err("duplicate TIAN_PROBE declaration".to_string());
                        }
                        let e_name = cols[1].trim().to_string();
                        let f_name = cols[2].trim().to_string();
                        if e_name.is_empty() || f_name.is_empty() {
                            return Err("TIAN_PROBE node name must not be empty".to_string());
                        }
                        builder.tian_probe_raw = Some((e_name, f_name));
                        Ok(())
                    }
                    "PROBE_NODE" => {
                        if cols.len() != 3 {
                            return Err(format!(
                                "PROBE_NODE requires exactly 3 tab columns, got {}",
                                cols.len()
                            ));
                        }
                        let label = cols[1].trim().to_string();
                        let node_name = cols[2].trim().to_string();
                        if label.is_empty() || node_name.is_empty() {
                            return Err("PROBE_NODE label and node name must not be empty".to_string());
                        }
                        builder.probe_nodes_raw.push((label, node_name));
                        Ok(())
                    }
                    other => Err(format!("unknown MNA_SIM directive: {other}")),
                })();
                if let Err(e) = parsed {
                    builder.parse_err = Some(e);
                }
            }
            ActiveFrame::SiPiAudit(builder) => {
                if builder.parse_err.is_some() {
                    continue;
                }
                let cols: Vec<&str> = trimmed.split('\t').collect();
                let kind = cols.first().copied().unwrap_or("");
                let parsed: Result<(), String> = (|| match kind {
                    "PT3" => {
                        if cols.len() != 4 {
                            return Err("PT3 requires 4 tab columns".to_string());
                        }
                        builder.loop_vertices.push(Point3Nm {
                            x_nm: parse_i64(Some(cols[1]), "pt3.x")?,
                            y_nm: parse_i64(Some(cols[2]), "pt3.y")?,
                            z_nm: parse_i64(Some(cols[3]), "pt3.z")?,
                        });
                        Ok(())
                    }
                    "POS_SEG" | "NEG_SEG" => {
                        if cols.len() != 8 {
                            return Err(format!("{kind} requires 8 tab columns"));
                        }
                        let seg = DiffSegment {
                            a: PointNm {
                                x_nm: parse_i64(Some(cols[1]), "seg.ax")?,
                                y_nm: parse_i64(Some(cols[2]), "seg.ay")?,
                            },
                            b: PointNm {
                                x_nm: parse_i64(Some(cols[3]), "seg.bx")?,
                                y_nm: parse_i64(Some(cols[4]), "seg.by")?,
                            },
                            layer: parse_i32(Some(cols[5]), "seg.layer")?,
                            width_nm: parse_i64(Some(cols[6]), "seg.width_nm")?,
                            ref_plane_id: parse_i32(Some(cols[7]), "seg.ref_plane_id")?,
                        };
                        if kind == "POS_SEG" {
                            builder.pos_segments.push(seg);
                        } else {
                            builder.neg_segments.push(seg);
                        }
                        Ok(())
                    }
                    "POS_VIA" | "NEG_VIA" => {
                        if cols.len() != 5 {
                            return Err(format!("{kind} requires 5 tab columns"));
                        }
                        let mut layers = Vec::new();
                        for tok in cols[3].split(',') {
                            let t = tok.trim();
                            if !t.is_empty() {
                                layers.push(parse_i32(Some(t), "via.layer")?);
                            }
                        }
                        let via = DiffVia {
                            center: PointNm {
                                x_nm: parse_i64(Some(cols[1]), "via.cx")?,
                                y_nm: parse_i64(Some(cols[2]), "via.cy")?,
                            },
                            layers,
                            height_nm: parse_i64(Some(cols[4]), "via.height_nm")?,
                        };
                        if kind == "POS_VIA" {
                            builder.pos_vias.push(via);
                        } else {
                            builder.neg_vias.push(via);
                        }
                        Ok(())
                    }
                    "SENS_PT" => {
                        if cols.len() != 3 {
                            return Err("SENS_PT requires 3 tab columns".to_string());
                        }
                        builder.sensitive_points.push(PointNm {
                            x_nm: parse_i64(Some(cols[1]), "sens.x")?,
                            y_nm: parse_i64(Some(cols[2]), "sens.y")?,
                        });
                        Ok(())
                    }
                    "FOREIGN_SEG" => {
                        if cols.len() != 9 {
                            return Err("FOREIGN_SEG requires 9 tab columns".to_string());
                        }
                        builder.foreign_segments.push(ForeignCopperSegment {
                            id: cols[1].to_string(),
                            net: cols[2].to_string(),
                            layer: parse_i32(Some(cols[3]), "foreign.layer")?,
                            a: PointNm {
                                x_nm: parse_i64(Some(cols[4]), "foreign.ax")?,
                                y_nm: parse_i64(Some(cols[5]), "foreign.ay")?,
                            },
                            b: PointNm {
                                x_nm: parse_i64(Some(cols[6]), "foreign.bx")?,
                                y_nm: parse_i64(Some(cols[7]), "foreign.by")?,
                            },
                            width_nm: parse_i64(Some(cols[8]), "foreign.width_nm")?,
                        });
                        Ok(())
                    }
                    "RING_PT" => {
                        if cols.len() != 3 {
                            return Err("RING_PT requires 3 tab columns".to_string());
                        }
                        builder.guard_ring_poly.push(PointNm {
                            x_nm: parse_i64(Some(cols[1]), "ring.x")?,
                            y_nm: parse_i64(Some(cols[2]), "ring.y")?,
                        });
                        Ok(())
                    }
                    "GUARD_VIA" => {
                        if cols.len() != 3 {
                            return Err("GUARD_VIA requires 3 tab columns".to_string());
                        }
                        builder.guard_via_points.push(PointNm {
                            x_nm: parse_i64(Some(cols[1]), "gvia.x")?,
                            y_nm: parse_i64(Some(cols[2]), "gvia.y")?,
                        });
                        Ok(())
                    }
                    "SLOT" => {
                        if cols.len() != 9 {
                            return Err("SLOT requires 9 tab columns".to_string());
                        }
                        builder.slots.push(DemandSlot {
                            slot_id: cols[1].to_string(),
                            rail_net: cols[2].to_string(),
                            return_net: cols[3].to_string(),
                            anchor_pt: PointNm {
                                x_nm: parse_i64(Some(cols[4]), "slot.ax")?,
                                y_nm: parse_i64(Some(cols[5]), "slot.ay")?,
                            },
                            min_value: parse_f64_fin(Some(cols[6]), "slot.min_val")?,
                            max_value: parse_f64_fin(Some(cols[7]), "slot.max_val")?,
                            max_distance_mm: parse_f64_fin(Some(cols[8]), "slot.max_dist")?,
                        });
                        Ok(())
                    }
                    "PASSIVE" => {
                        if cols.len() != 9 {
                            return Err("PASSIVE requires 9 tab columns".to_string());
                        }
                        let val = if cols[6].eq_ignore_ascii_case("nan") {
                            None
                        } else {
                            Some(parse_f64_fin(Some(cols[6]), "passive.val")?)
                        };
                        builder.installed.push(InstalledPassive {
                            ref_des: cols[1].to_string(),
                            net_a: cols[2].to_string(),
                            net_b: cols[3].to_string(),
                            center: PointNm {
                                x_nm: parse_i64(Some(cols[4]), "passive.cx")?,
                                y_nm: parse_i64(Some(cols[5]), "passive.cy")?,
                            },
                            value: val,
                            dnp: cols[7] == "1",
                            share_capacity: parse_i64(Some(cols[8]), "passive.share_cap")?.max(1) as usize,
                        });
                        Ok(())
                    }
                    "PLANE" => {
                        if cols.len() != 5 {
                            return Err("PLANE requires 5 tab columns".to_string());
                        }
                        builder.ref_plane_bounds = Some(BoundsNm {
                            min_x_nm: parse_i64(Some(cols[1]), "plane.min_x")?,
                            min_y_nm: parse_i64(Some(cols[2]), "plane.min_y")?,
                            max_x_nm: parse_i64(Some(cols[3]), "plane.max_x")?,
                            max_y_nm: parse_i64(Some(cols[4]), "plane.max_y")?,
                        });
                        Ok(())
                    }
                    "VOID" => {
                        if cols.len() != 5 {
                            return Err("VOID requires 5 tab columns".to_string());
                        }
                        builder.ref_plane_voids.push(BoundsNm {
                            min_x_nm: parse_i64(Some(cols[1]), "void.min_x")?,
                            min_y_nm: parse_i64(Some(cols[2]), "void.min_y")?,
                            max_x_nm: parse_i64(Some(cols[3]), "void.max_x")?,
                            max_y_nm: parse_i64(Some(cols[4]), "void.max_y")?,
                        });
                        Ok(())
                    }
                    "TRACE" => {
                        if cols.len() != 8 {
                            return Err("TRACE requires 8 tab columns".to_string());
                        }
                        builder.signal_traces.push(TraceSeg2D {
                            id: cols[1].to_string(),
                            layer: parse_i32(Some(cols[2]), "trace.layer")?,
                            a: PointNm {
                                x_nm: parse_i64(Some(cols[3]), "trace.ax")?,
                                y_nm: parse_i64(Some(cols[4]), "trace.ay")?,
                            },
                            b: PointNm {
                                x_nm: parse_i64(Some(cols[5]), "trace.bx")?,
                                y_nm: parse_i64(Some(cols[6]), "trace.by")?,
                            },
                            width_nm: parse_i64(Some(cols[7]), "trace.width_nm")?,
                        });
                        Ok(())
                    }
                    "TRANS" => {
                        if cols.len() != 7 {
                            return Err("TRANS requires 7 tab columns".to_string());
                        }
                        let stub = if cols[6].eq_ignore_ascii_case("nan") {
                            None
                        } else {
                            Some(parse_f64_fin(Some(cols[6]), "trans.stub_mm")?)
                        };
                        builder.transitions.push(SignalViaTransition {
                            id: cols[1].to_string(),
                            center: PointNm {
                                x_nm: parse_i64(Some(cols[2]), "trans.cx")?,
                                y_nm: parse_i64(Some(cols[3]), "trans.cy")?,
                            },
                            from_layer: parse_i32(Some(cols[4]), "trans.from")?,
                            to_layer: parse_i32(Some(cols[5]), "trans.to")?,
                            via_stub_mm: stub,
                        });
                        Ok(())
                    }
                    "GND_VIA_LIST_KNOWN" => {
                        builder.has_gnd_return_vias_flag = true;
                        Ok(())
                    }
                    "GND_VIA" => {
                        if cols.len() != 3 {
                            return Err("GND_VIA requires 3 tab columns".to_string());
                        }
                        builder.has_gnd_return_vias_flag = true;
                        builder.gnd_return_vias.push(PointNm {
                            x_nm: parse_i64(Some(cols[1]), "gnd_via.x")?,
                            y_nm: parse_i64(Some(cols[2]), "gnd_via.y")?,
                        });
                        Ok(())
                    }
                    "TVIA" => {
                        if cols.len() != 6 {
                            return Err("TVIA requires 6 tab columns".to_string());
                        }
                        let solid = match cols[5] {
                            "1" => Some(true),
                            "0" => Some(false),
                            _ => None,
                        };
                        builder.thermal_vias.push(ThermalViaCandidate {
                            id: cols[1].to_string(),
                            center: PointNm {
                                x_nm: parse_i64(Some(cols[2]), "tvia.cx")?,
                                y_nm: parse_i64(Some(cols[3]), "tvia.cy")?,
                            },
                            drill_nm: parse_i64(Some(cols[4]), "tvia.drill_nm")?,
                            solid_connected: solid,
                        });
                        Ok(())
                    }
                    other => Err(format!("unknown SIPI_AUDIT directive: {other}")),
                })();
                if let Err(e) = parsed {
                    builder.parse_err = Some(e);
                }
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_cli(input: &str) -> String {
        let mut out = Vec::new();
        assert!(process_stream(io::Cursor::new(input.as_bytes()), &mut out));
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn ipc_bus_plan_and_route3d_plan_directives_zero_collision() {
        let bus_input = "\
BUS_PLAN 2 50400 252000 127000 105000 250000 150000 380000 10000 50000 16
LAYERS\t1,2
FRAME\t0\t0\t1073741824\t0\t0\t1073741824\t0\t4032000\t650000\t650000\t252000
LANE\tL1\tL1\t0\t1\t1\t1\t0\t1\t1\t0
LANE\tL2\tL2\t1\t3\t1\t1\t0\t1\t1\t0
LANE\tL3\tL3\t2\t0\t1\t1\t0\t1\t1\t0
LANE\tL4\tL4\t3\t2\t1\t1\t0\t1\t1\t0
VIA_RULE\t3\t0
END
QUIT
";
        let resp = run_cli(bus_input);
        assert!(resp.contains("OK_BUS_PLAN 4 3 4 4 4 "), "resp:\n{resp}");
        assert!(resp.contains("PLAN_CORRIDOR\t"));
        assert!(resp.contains("PLAN_MASK\t"));
        assert!(resp.contains("PLAN_VIA\t"));
        assert!(!resp.contains("HINT_CORRIDOR\t"), "V2 BUS_PLAN must use PLAN_CORRIDOR, not HINT_CORRIDOR");

        // Verify ROUTE3D parses both legacy HINT_CORRIDOR/HINT_VIA and new PLAN_CORRIDOR/PLAN_MASK/PLAN_VIA cleanly
        let r3d_input = "\
ROUTE3D 100000 150000 150000 200000 400000 1 1,2
WINDOW -2000000 -2000000 6000000 2000000
USABLE -2000000 -2000000 6000000 2000000
PAD3D\tP1\tSIG\t1\t0\t0\t-150000\t-150000\t150000\t150000
PAD3D\tP2\tSIG\t1\t4000000\t0\t3850000\t-150000\t4150000\t150000
CONN3D\tC1\tSIG\t1\t1\t0\t0\t4000000\t0\t-150000\t-150000\t150000\t150000\t3850000\t-150000\t4150000\t150000\t10
HINT_CORRIDOR\tSIG\t1\t0\t-300000\t4000000\t300000
HINT_VIA\tSIG\t2000000\t0
PLAN_CORRIDOR\tC1\t1\t0\t-300000\t4000000\t300000\t0\t40
PLAN_MASK\tC1\t0\t4000000\t1\t80
PLAN_VIA\tC1\t0\t2000000\t0\t1\t2\t300000\t0
END
QUIT
";
        let r_resp = run_cli(r3d_input);
        assert!(r_resp.starts_with("OK_ROUTE3D "), "r_resp:\n{r_resp}");
    }

    #[test]
    fn ipc_tune_bus_with_jlcpcb_preset_and_override() {
        let input = "\
TUNE_BUS DDR3_BYTE0 200000 150000 8000
STACKUP_PRESET\tjlc_4l_7628
STACKUP_LAYER\t1\tmicrostrip\t5873\t5873\t0
VIA_MODEL\t9500\t6250\t0\t0
TARGET\texplicit\t107130\t0\t1000
REGION\t0\t1\t0\t-1400000\t12000000\t0\t0
REGION\t1\t1\t0\t0\t12000000\t1400000\t0,1
REGION\t2\t1\t0\t1400000\t12000000\t2800000\t1,2
REGION\t3\t1\t0\t2800000\t12000000\t4200000\t2
REGION_OBS\t3\t0\t3100000\t12000000\t5000000
LANE_SINGLE\tDQ0\tDQ0\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t0\t11000000\t0
LANE_SINGLE\tDQ1\tDQ1\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t1400000\t11000000\t1400000
LANE_SINGLE\tDQ2\tDQ2\t1\t15\t200000\t200000\t150000\t250000\t100000\t1000000\t2800000\t11000000\t2800000
END
QUIT
";
        let resp = run_cli(input);
        assert!(resp.starts_with("OK_TUNE_BUS 3 107130 1000 "), "resp:\n{resp}");
        assert!(resp.contains("LANE_OUT\tDQ2\t"));
    }

    #[test]
    fn ipc_mna_sim_sparam2_and_pdn_z11() {
        // 1) SPARAM2 on SDR Ch2 (L8=1.5uH, Q=80)
        let sp_input = "\
MNA_SIM SPARAM2 1e6 20e6 201
C\tCin1\tIN\tA\t1.2e-9
L\tLsh\tA\tGND\t1.5e-6\t0\t80
C\tCin2\tA\tB\t1.2e-9
C\tCsh1\tB\tGND\t680e-12
L\tLser\tB\tC\t1.5e-6\t0\t80
C\tCsh2\tC\tGND\t680e-12
C\tCout\tC\tOUT\t100e-9
PORT\t1\tIN\tGND\t50
PORT\t2\tOUT\tGND\t50
END
QUIT
";
        let resp = run_cli(sp_input);
        let first_line = resp.lines().next().unwrap_or("");
        assert!(first_line.starts_with("OK_MNA_SIM SPARAM2 201 "), "resp:\n{first_line}");
        let hdr: Vec<&str> = first_line.split_whitespace().collect();
        assert_eq!(hdr.len(), 11, "header tokens: {hdr:?}");
        let f0_hz: f64 = hdr[5].parse().unwrap();
        let il_f0_db: f64 = hdr[7].parse().unwrap();
        let s11_f0_db: f64 = hdr[8].parse().unwrap();
        assert!((f0_hz * 1e-6 - 4.5505).abs() < 0.02, "f0={f0_hz}");
        assert!((il_f0_db - 0.189).abs() < 0.02, "il_f0={il_f0_db}");
        assert!((s11_f0_db - (-23.66)).abs() < 0.1, "s11_f0={s11_f0_db}");
        assert!(resp.contains("\nSPT "));

        // 2) PDN_Z11 on 10uF (5mOhm, 1nH) || 100nF (20mOhm, 0.5nH)
        let pdn_input = "\
MNA_SIM PDN_Z11 10e3 1e9 1001
R\tR1\tVDD\tN1a\t5e-3
L\tL1\tN1a\tN1b\t1e-9\t0\t0
C\tC1\tN1b\tGND\t10e-6
R\tR2\tVDD\tN2a\t20e-3
L\tL2\tN2a\tN2b\t0.5e-9\t0\t0
C\tC2\tN2b\tGND\t100e-9
PORT\t1\tVDD\tGND\t50
END
QUIT
";
        let pdn_resp = run_cli(pdn_input);
        let hdr_line = pdn_resp.lines().next().unwrap_or("");
        assert!(hdr_line.starts_with("OK_MNA_SIM PDN_Z11 1001 "), "pdn:\n{hdr_line}");
        assert!(pdn_resp.contains("\nSRF "));
        assert!(pdn_resp.contains("\nANTI "));
        assert!(pdn_resp.contains("\nZPT "));
        let anti_line = pdn_resp.lines().find(|l| l.starts_with("ANTI ")).unwrap();
        let atoks: Vec<&str> = anti_line.split_whitespace().collect();
        let f_anti: f64 = atoks[1].parse().unwrap();
        let z_anti: f64 = atoks[2].parse().unwrap();
        assert!((f_anti * 1e-6 - 12.945).abs() < 0.05, "f_anti={f_anti}");
        assert!((z_anti * 1e3 - 270.83).abs() < 1.0, "z_anti={z_anti}");
    }

    #[test]
    fn ipc_mna_sim_tian_ac_and_tran_and_topology_err() {
        // 1) TIAN_AC on Tian (2001) Fig. 9
        let tian_input = "\
MNA_SIM TIAN_AC 1e2 1e4 5
R\tRx\tin\t0\t200e3
R\tRin\tin\t0\t50e3
R\tRf\tin\tfb_e\t100e3
R\tRout\tout_f\t0\t1e6
VCCS\tGm\tout_f\t0\tin\t0\t1e-3
TIAN_PROBE\tfb_e\tout_f
END
QUIT
";
        let tresp = run_cli(tian_input);
        assert!(tresp.starts_with("OK_MNA_SIM TIAN_AC 5 "), "tresp:\n{tresp}");
        let tpt = tresp.lines().find(|l| l.starts_with("TPT ")).unwrap();
        let ttoks: Vec<&str> = tpt.split_whitespace().collect();
        let t_true_db: f64 = ttoks[2].parse().unwrap();
        let expected_db = 20.0 * 35.087_719_f64.log10();
        assert!((t_true_db - expected_db).abs() < 1e-3, "t_true_db={t_true_db}");

        // 2) TRAN on SLAA571A 2-stage RC with stride=20 (verifies STAT keeps full dt precision!)
        let tran_input = "\
MNA_SIM TRAN 1e-6 2.8e-3 20
V\tVin\tIN\t0\t1.0\t0\t0
R\tR1\tIN\tN1\t10e3
C\tC1\tN1\t0\t22e-9\t1.0
R\tR2\tN1\tN2\t10e3
C\tC2\tN2\t0\t22e-9\t1.0
R\tRs1\tN2\tSH\t100
C\tCsh\tSH\t0\t20e-12\t0.0
PROBE_NODE\tVcsh\tSH
END
QUIT
";
        let wresp = run_cli(tran_input);
        assert!(wresp.starts_with("OK_MNA_SIM TRAN "), "wresp:\n{wresp}");
        let stat_line = wresp.lines().find(|l| l.starts_with("STAT\t")).unwrap();
        let stoks: Vec<&str> = stat_line.split('\t').collect();
        assert_eq!(stoks.len(), 6, "stoks={stoks:?}");
        assert_eq!(stoks[1], "Vcsh");
        let t12_us: f64 = stoks[4].parse::<f64>().unwrap() * 1e6;
        let t16_us: f64 = stoks[5].parse::<f64>().unwrap() * 1e6;
        assert!((t12_us - 970.45).abs() < 0.5, "t12_us={t12_us}");
        assert!((t16_us - 2568.41).abs() < 0.5, "t16_us={t16_us}");
        assert!(wresp.contains("\nWPT "));

        // 3) Topology rejection over IPC returns structured ERR + END cleanly without crashing
        let bad_input = "\
MNA_SIM TRAN 1e-6 1e-3 1
V\tV1\tA\t0\t5\t0\t0
V\tV2\tA\t0\t3\t0\t0
PROBE_NODE\tVa\tA
END
QUIT
";
        let eresp = run_cli(bad_input);
        assert!(eresp.starts_with("ERR MNA_V_LOOP:"), "eresp:\n{eresp}");
        assert!(eresp.contains("\nEND\n"));
    }

    #[test]
    fn ipc_redteam_p0_01_to_04_and_persistent_ping() {
        // P0-01a: Exact Section-4 input #1 (10 Ohm + missing probe) + subsequent PING in same session
        let p01_a = "\
MNA_SIM TRAN 1e-6 2e-6 1
R\tR1\ta\t0\t10
PROBE_NODE\tx\tmissing
END
PING
QUIT
";
        let r01a = run_cli(p01_a);
        assert!(r01a.starts_with("ERR "), "P0-01a must return ERR:\n{r01a}");
        assert!(!r01a.contains("OK_MNA_SIM"), "P0-01a must never emit OK header:\n{r01a}");
        assert!(r01a.contains("\nEND\nPONG\nEND\n"), "persistent session must survive for PING:\n{r01a}");

        // P0-01b: Prepending 1 V voltage source must NOT leak -0.1 A branch current as voltage!
        let p01_b = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\ta\t0\t1\t0\t0
R\tR1\ta\t0\t10
PROBE_NODE\tx\tmissing
END
PING
QUIT
";
        let r01b = run_cli(p01_b);
        assert!(r01b.starts_with("ERR "), "P0-01b must return ERR:\n{r01b}");
        assert!(!r01b.contains("OK_MNA_SIM"));
        assert!(r01b.contains("\nEND\nPONG\nEND\n"));

        // P0-02: Exact Section-4 input #2 (PDN missing port node -> ERR; valid node a -> 10 Ohm)
        let p02_bad = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\tmissing\t0\t50
END
PING
QUIT
";
        let r02_bad = run_cli(p02_bad);
        assert!(r02_bad.starts_with("ERR "), "P0-02 bad port must return ERR:\n{r02_bad}");
        assert!(r02_bad.contains("\nEND\nPONG\nEND\n"));

        let p02_ok = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\ta\t0\t50
END
QUIT
";
        let r02_ok = run_cli(p02_ok);
        let zpt = r02_ok.lines().find(|l| l.starts_with("ZPT ")).unwrap();
        let ztoks: Vec<&str> = zpt.split_whitespace().collect();
        let z_ohm: f64 = ztoks[2].parse().unwrap();
        assert!((z_ohm - 10.0).abs() < 1e-12, "expected 10 Ohm, got {z_ohm}");

        // P0-03: Exact Section-4 input #3 (5 V rail + 1 A into 1 mH cutset inductor)
        let p03 = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\tv\t0\t5\t0\t0
R\tR1\tv\t0\t100
I\tI1\t0\ta\t1\t0\t0
L\tL1\ta\t0\t1e-3
PROBE_NODE\tv\tv
PROBE_NODE\tx\ta
END
QUIT
";
        let r03 = run_cli(p03);
        assert!(r03.starts_with("OK_MNA_SIM TRAN 3 "), "r03:\n{r03}");
        let wpts: Vec<&str> = r03.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts.len(), 3);
        for w in wpts {
            let toks: Vec<&str> = w.split_whitespace().collect();
            let vv: f64 = toks[2].parse().unwrap();
            let va: f64 = toks[3].parse().unwrap();
            assert!((vv - 5.0).abs() < 1e-12, "5V rail corrupted: {w}");
            assert!(va.abs() < 1e-12, "inductor node spiked: {w}");
        }
        assert!(r03.contains("\nEVIDENCE inductorQOrDcr\n"), "r03:\n{r03}");
        assert!(r03.contains("\nWARN index2_li_cutset:"), "r03:\n{r03}");

        // P0-04: Exact Section-4 input #4 (1 A charging 1 uF: waveform 0,1,2 V preserved, STAT NaN + WARN)
        let p04 = "\
MNA_SIM TRAN 1e-6 2e-6 1
I\tI1\t0\ta\t1\t0\t0
C\tC1\ta\t0\t1e-6
PROBE_NODE\tx\ta
END
QUIT
";
        let r04 = run_cli(p04);
        assert!(r04.starts_with("OK_MNA_SIM TRAN 3 "), "r04:\n{r04}");
        let stat = r04.lines().find(|l| l.starts_with("STAT\t")).unwrap();
        assert_eq!(stat, "STAT\tx\tNaN\tNaN\tNaN\tNaN", "r04 stat:\n{stat}");
        let wpts: Vec<&str> = r04.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts.len(), 3);
        let v_last: f64 = wpts[2].split_whitespace().nth(2).unwrap().parse().unwrap();
        assert!((v_last - 2.0).abs() < 1e-12, "v_last={v_last}");
        assert!(r04.contains("\nEVIDENCE capacitorEsrEsl\n"), "r04:\n{r04}");
        assert!(
            r04.contains("\nWARN tran_steady_state_target_unavailable:"),
            "r04 must report DC target failure reason via WARN:\n{r04}"
        );
    }

    #[test]
    fn ipc_redteam_p1_15_17_18_and_p2_10() {
        // P1-15: Lossless shortest round-trip f64 formatting distinguishes 0.01 vs 0.0100002 s!
        let p15 = "\
MNA_SIM TRAN 2e-7 0.0100002 50000
R\tR1\ta\t0\t10
PROBE_NODE\tx\ta
END
QUIT
";
        let r15 = run_cli(p15);
        assert!(r15.starts_with("OK_MNA_SIM TRAN 3 "), "r15:\n{r15}");
        let wpts: Vec<f64> = r15
            .lines()
            .filter(|l| l.starts_with("WPT "))
            .map(|l| l.split_whitespace().nth(1).unwrap().parse::<f64>().unwrap())
            .collect();
        assert_eq!(wpts.len(), 3);
        assert!(wpts[1] < wpts[2], "timestamps must remain strictly increasing: {wpts:?}");
        assert!((wpts[1] - 0.01).abs() < 1e-12);
        assert!((wpts[2] - 0.0100002).abs() < 1e-12);

        // P1-17: 0-probe TRAN emits WPT <t> cleanly with 0 STAT lines and explicit WARN
        let p17 = "\
MNA_SIM TRAN 1e-6 2e-6 1
R\tR1\ta\t0\t10
END
QUIT
";
        let r17 = run_cli(p17);
        assert!(r17.starts_with("OK_MNA_SIM TRAN 3 "), "r17:\n{r17}");
        assert!(!r17.contains("\nSTAT\t"));
        let wpts17: Vec<&str> = r17.lines().filter(|l| l.starts_with("WPT ")).collect();
        assert_eq!(wpts17.len(), 3);
        assert_eq!(wpts17[0].split_whitespace().count(), 2);
        assert!(r17.contains("\nWARN tran_no_probe_nodes:"));

        // P1-18: Ideal 1 uF PDN emits EVIDENCE capacitorEsrEsl
        let p18 = "\
MNA_SIM PDN_Z11 100 1000 2
C\tC1\ta\t0\t1e-6
PORT\t1\ta\t0\t50
END
QUIT
";
        let r18 = run_cli(p18);
        assert!(r18.starts_with("OK_MNA_SIM PDN_Z11 2 "), "r18:\n{r18}");
        assert!(r18.contains("\nEVIDENCE capacitorEsrEsl\n"), "r18:\n{r18}");

        // P2-10a: p3 > 200000 rejected instead of silently clamped
        let p210_a = "\
MNA_SIM TRAN 1e-6 0.200001 200001
R\tR1\ta\t0\t10
END
QUIT
";
        assert!(run_cli(p210_a).starts_with("ERR "));

        // P2-10b: Trailing extra tokens on V line (e.g. PULSE) rejected
        let p210_b = "\
MNA_SIM TRAN 1e-6 2e-6 1
V\tV1\ta\t0\t1\t0\t0\tPULSE
R\tR1\ta\t0\t10
END
QUIT
";
        assert!(run_cli(p210_b).starts_with("ERR "));

        // P2-10c: Duplicate PORT 1 rejected
        let p210_c = "\
MNA_SIM PDN_Z11 100 1000 2
R\tR1\ta\t0\t10
PORT\t1\ta\t0\t50
PORT\t1\ta\t0\t75
END
QUIT
";
        assert!(run_cli(p210_c).starts_with("ERR "));
    }

    #[test]
    fn ipc_sipi_audit_decouple_diff_crystal_and_thermal() {
        let dec = "\
SIPI_AUDIT DECOUPLE_LOOP\tR2_U1_C1\tU1\tC1\t25.0\t1\t1
PT3\t0\t0\t0
PT3\t2000000\t0\t0
PT3\t2000000\t2000000\t0
PT3\t0\t2000000\t0
END
QUIT
";
        let r_dec = run_cli(dec);
        assert!(r_dec.starts_with("OK_SIPI_AUDIT\tDECOUPLE_LOOP\tPass\tR2_U1_C1\t"), "r_dec:\n{r_dec}");

        let dp = "\
SIPI_AUDIT DIFF_PAIR\tR3_USB\tUSB_DP_DM\t0.5\t0.1\t0.6\t0.7\t0.95\t3.0\t0\t0
POS_SEG\t0\t0\t10000000\t0\t1\t200000\t15
NEG_SEG\t0\t400000\t10000000\t400000\t1\t200000\t15
END
QUIT
";
        let r_dp = run_cli(dp);
        assert!(r_dp.starts_with("OK_SIPI_AUDIT\tDIFF_PAIR\tPass\tR3_USB\t"), "r_dp:\n{r_dp}");
        assert!(r_dp.contains("METRIC\tcommit_ready\t1\n"));

        let xt = "\
SIPI_AUDIT CRYSTAL_GUARD\tR4_Y1\tY1\t1\t0.5\t0\t0\t2.0
SENS_PT\t0\t0
FOREIGN_SEG\tL1\tCLK_AGG\t1\t100000\t0\t100000\t2000000\t150000
END
QUIT
";
        let r_xt = run_cli(xt);
        assert!(r_xt.starts_with("OK_SIPI_AUDIT\tCRYSTAL_GUARD\tFail\tR4_Y1\t"), "r_xt:\n{r_xt}");

        let th = "\
SIPI_AUDIT THERMAL_PAD\tR8_U1\t0\t0\t4000000\t4000000\t4\t0.2\t2.0\t1
TVIA\tV1\t1000000\t1000000\t300000\t1
TVIA\tV2\t3000000\t1000000\t300000\t1
TVIA\tV3\t1000000\t3000000\t300000\t1
TVIA\tV4\t3000000\t3000000\t300000\t1
END
QUIT
";
        let r_th = run_cli(th);
        assert!(r_th.starts_with("OK_SIPI_AUDIT\tTHERMAL_PAD\tPass\tR8_U1\t"), "r_th:\n{r_th}");
    }
}
