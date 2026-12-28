use crate::parse::{fmt_ipc_f64, sanitize_field};
use eda_core::si_pi_audit::{
    audit_crystal_guard, audit_decoupling_loop, audit_diff_pair, audit_missing_components,
    audit_reference_return_path, audit_thermal_pad_vias, AuditFinding, CrystalGuardSpec,
    DecouplingLoopSpec, DemandSlot, DiffPairAuditSpec, DiffSegment, DiffVia,
    ForeignCopperSegment, InstalledPassive, Point3Nm, ReferenceReturnSpec, SignalViaTransition,
    ThermalPadAuditSpec, ThermalViaCandidate, TraceSeg2D, Verdict,
};
use eda_core::{BoundsNm, PointNm};
use std::io::Write;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SiPiAuditMode {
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

pub(crate) struct SiPiAuditBuilder {
    mode: SiPiAuditMode,
    pub(crate) rule_id: String,
    pub(crate) parse_err: Option<String>,
    // DecoupleLoop
    pub(crate) ic_ref: String,
    pub(crate) cap_ref: String,
    pub(crate) max_loop_area_mm2: f64,
    pub(crate) has_ref_plane: bool,
    pub(crate) has_return_copper: bool,
    pub(crate) loop_vertices: Vec<Point3Nm>,
    // DiffPair
    pub(crate) pair_name: String,
    pub(crate) pos_segments: Vec<DiffSegment>,
    pub(crate) neg_segments: Vec<DiffSegment>,
    pub(crate) pos_vias: Vec<DiffVia>,
    pub(crate) neg_vias: Vec<DiffVia>,
    pub(crate) pos_via_height_nm: i64,
    pub(crate) neg_via_height_nm: i64,
    pub(crate) max_skew_mm: f64,
    pub(crate) min_edge_gap_mm: f64,
    pub(crate) max_edge_gap_mm: f64,
    pub(crate) min_parallel_ratio: f64,
    pub(crate) cos_angle_min: f64,
    pub(crate) max_uncoupled_span_mm: Option<f64>,
    // CrystalGuard
    pub(crate) crystal_ref: String,
    pub(crate) sensitive_layer: i32,
    pub(crate) keepout_clearance_mm: f64,
    pub(crate) require_ring: bool,
    pub(crate) ring_gnd: bool,
    pub(crate) max_via_spacing_mm: f64,
    pub(crate) sensitive_points: Vec<PointNm>,
    pub(crate) foreign_segments: Vec<ForeignCopperSegment>,
    pub(crate) guard_ring_poly: Vec<PointNm>,
    pub(crate) guard_via_points: Vec<PointNm>,
    // MissingComp
    pub(crate) slots: Vec<DemandSlot>,
    pub(crate) installed: Vec<InstalledPassive>,
    // RefReturn
    pub(crate) ref_plane_bounds: Option<BoundsNm>,
    pub(crate) ref_plane_voids: Vec<BoundsNm>,
    pub(crate) signal_traces: Vec<TraceSeg2D>,
    pub(crate) transitions: Vec<SignalViaTransition>,
    pub(crate) gnd_return_vias: Vec<PointNm>,
    pub(crate) has_gnd_return_vias_flag: bool,
    pub(crate) min_void_clearance_mm: f64,
    pub(crate) min_plane_edge_mm: f64,
    pub(crate) max_return_via_dist_mm: f64,
    pub(crate) max_via_stub_mm: Option<f64>,
    // ThermalPad
    pub(crate) epad_bounds: BoundsNm,
    pub(crate) thermal_vias: Vec<ThermalViaCandidate>,
    pub(crate) min_in_pad_vias: usize,
    pub(crate) min_density_per_mm2: f64,
    pub(crate) max_coverage_radius_mm: f64,
    pub(crate) require_solid_connection: bool,
}

impl SiPiAuditBuilder {
    pub(crate) fn new(mode: SiPiAuditMode, rule_id: String, parse_err: Option<String>) -> Self {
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

    pub(crate) fn execute_and_write<W: Write>(self, out: &mut W) {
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
