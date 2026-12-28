use crate::parse::{fmt_ipc_f64, sanitize_field};
use eda_core::mna_spice::rf_analog::logspace_hz;
use eda_core::mna_spice::{
    compile_circuit, compute_transient_probe_stats_checked, solve_dc, solve_pdn_z11, solve_sparam2,
    solve_tian_ac, solve_transient, AnalysisKind, Element, GminPolicy, LinearSolverConfig, NodeId,
    PortSpec, ScopeEvidence, TargetSource, TopologyWarning, TransientConfig, TransientMethod,
};
use std::collections::BTreeMap;
use std::io::Write;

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
pub(crate) enum MnaSimMode {
    SParam2,
    PdnZ11,
    TianAc,
    Tran,
}

pub(crate) struct MnaSimBuilder {
    mode: MnaSimMode,
    p1: f64,
    p2: f64,
    p3: usize,
    node_map: BTreeMap<String, NodeId>,
    next_node: usize,
    pub(crate) elements: Vec<Element>,
    /// Deferred raw node names: resolved read-only against `node_map` AFTER all elements are parsed.
    pub(crate) port1_raw: Option<(String, String, f64)>,
    pub(crate) port2_raw: Option<(String, String, f64)>,
    pub(crate) tian_probe_raw: Option<(String, String)>,
    pub(crate) probe_nodes_raw: Vec<(String, String)>,
    pub(crate) parse_err: Option<String>,
}

impl MnaSimBuilder {
    pub(crate) fn new(mode: MnaSimMode, p1: f64, p2: f64, p3: usize, parse_err: Option<String>) -> Self {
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

    pub(crate) fn intern_node(&mut self, name: &str) -> Result<NodeId, String> {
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

    pub(crate) fn execute_and_write<W: Write>(self, out: &mut W) {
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
