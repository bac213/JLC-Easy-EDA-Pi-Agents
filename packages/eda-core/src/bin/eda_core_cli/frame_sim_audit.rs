use crate::mna_builder::{MnaSimBuilder, MnaSimMode};
use crate::parse::{parse_f64_fin, parse_i32, parse_i64, parse_u32};
use crate::sipi_builder::{SiPiAuditBuilder, SiPiAuditMode};
use eda_core::mna_spice::{Complex64, Element, Waveform};
use eda_core::si_pi_audit::{
    DemandSlot, DiffSegment, DiffVia, ForeignCopperSegment, InstalledPassive, Point3Nm,
    SignalViaTransition, ThermalViaCandidate, TraceSeg2D,
};
use eda_core::{BoundsNm, PointNm};

pub(crate) fn open_mna_sim(rest: &str) -> MnaSimBuilder {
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
    MnaSimBuilder::new(mode, p1, p2, p3, parse_err)
}

pub(crate) fn feed_mna_sim(builder: &mut MnaSimBuilder, trimmed: &str) {
    if builder.parse_err.is_some() {
        return;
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

pub(crate) fn open_sipi_audit(rest: &str) -> SiPiAuditBuilder {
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
    builder
}

pub(crate) fn feed_sipi_audit(builder: &mut SiPiAuditBuilder, trimmed: &str) {
    if builder.parse_err.is_some() {
        return;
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
