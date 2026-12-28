use crate::frame_bus::{
    feed_bus_diag, feed_bus_plan, finish_bus_diag, finish_bus_plan, open_bus_diag, open_bus_plan,
    BusDiagFrame, BusPlanFrame,
};
use crate::frame_layout::{
    feed_clearance, feed_gnn_infer, feed_legalize, finish_clearance, finish_gnn_infer,
    finish_legalize, open_clearance, open_gnn_infer, open_legalize, ClearanceFrame, GnnInferFrame,
    LegalizeFrame,
};
use crate::frame_route::{
    feed_problem, feed_relaxed, feed_route3d, finish_problem, finish_relaxed, finish_route3d,
    open_problem, open_relaxed, open_route3d, ProblemFrame, RelaxedFrame, Route3DFrame,
};
use crate::frame_sim_audit::{feed_mna_sim, feed_sipi_audit, open_mna_sim, open_sipi_audit};
use crate::frame_tune::{
    feed_tune_bus, feed_tune_diff, feed_tune_single, finish_tune_bus, finish_tune_diff,
    finish_tune_single, open_tune_bus, open_tune_single_or_diff, TuneBusFrame, TuneDiffFrame,
    TuneSingleFrame,
};
use crate::mna_builder::MnaSimBuilder;
use crate::sipi_builder::SiPiAuditBuilder;
use eda_core::gnn::SubcircuitGnnEngine;
use std::io::Write;

pub(crate) enum ActiveFrame {
    None,
    Problem(ProblemFrame),
    Route3D(Route3DFrame),
    Relaxed(RelaxedFrame),
    Clearance(ClearanceFrame),
    GnnInfer(GnnInferFrame),
    TuneSingle(TuneSingleFrame),
    TuneDiff(TuneDiffFrame),
    BusDiag(BusDiagFrame),
    Legalize(LegalizeFrame),
    BusPlan(BusPlanFrame),
    TuneBus(TuneBusFrame),
    MnaSim(MnaSimBuilder),
    SiPiAudit(SiPiAuditBuilder),
}

pub(crate) fn open_frame(tag: &str, rest: &str) -> ActiveFrame {
    match tag {
        "PROBLEM" => ActiveFrame::Problem(open_problem(rest)),
        "ROUTE3D" => ActiveFrame::Route3D(open_route3d(rest)),
        "RELAXED" => ActiveFrame::Relaxed(open_relaxed(rest)),
        "CLEARANCE" => ActiveFrame::Clearance(open_clearance(rest)),
        "GNN_INFER" => ActiveFrame::GnnInfer(open_gnn_infer(rest)),
        "TUNE_SINGLE" | "TUNE_DIFF" => open_tune_single_or_diff(tag, rest),
        "BUS_PLAN" => ActiveFrame::BusPlan(open_bus_plan(rest)),
        "MNA_SIM" => ActiveFrame::MnaSim(open_mna_sim(rest)),
        "SIPI_AUDIT" => ActiveFrame::SiPiAudit(open_sipi_audit(rest)),
        "TUNE_BUS" => ActiveFrame::TuneBus(open_tune_bus(rest)),
        "BUS_DIAG" => ActiveFrame::BusDiag(open_bus_diag(rest)),
        "LEGALIZE" => ActiveFrame::Legalize(open_legalize(rest)),
        _ => ActiveFrame::None,
    }
}

pub(crate) fn feed_line(frame: &mut ActiveFrame, line: &str, trimmed: &str) {
    match frame {
        ActiveFrame::None => {}
        ActiveFrame::Problem(f) => feed_problem(f, trimmed),
        ActiveFrame::Route3D(f) => feed_route3d(f, line, trimmed),
        ActiveFrame::Relaxed(f) => feed_relaxed(f, line, trimmed),
        ActiveFrame::Clearance(f) => feed_clearance(f, line, trimmed),
        ActiveFrame::GnnInfer(f) => feed_gnn_infer(f, line),
        ActiveFrame::TuneSingle(f) => feed_tune_single(f, trimmed),
        ActiveFrame::TuneDiff(f) => feed_tune_diff(f, trimmed),
        ActiveFrame::BusDiag(f) => feed_bus_diag(f, trimmed),
        ActiveFrame::Legalize(f) => feed_legalize(f, trimmed),
        ActiveFrame::BusPlan(f) => feed_bus_plan(f, trimmed),
        ActiveFrame::TuneBus(f) => feed_tune_bus(f, trimmed),
        ActiveFrame::MnaSim(builder) => feed_mna_sim(builder, trimmed),
        ActiveFrame::SiPiAudit(builder) => feed_sipi_audit(builder, trimmed),
    }
}

pub(crate) fn finish_frame<W: Write>(
    frame: ActiveFrame,
    out: &mut W,
    gnn_engine: &mut Option<SubcircuitGnnEngine>,
) -> bool {
    match frame {
        ActiveFrame::None => return false,
        ActiveFrame::Problem(f) => finish_problem(f, out),
        ActiveFrame::Route3D(f) => finish_route3d(f, out),
        ActiveFrame::Relaxed(f) => finish_relaxed(f, out),
        ActiveFrame::Clearance(f) => finish_clearance(f, out),
        ActiveFrame::GnnInfer(f) => finish_gnn_infer(f, out, gnn_engine),
        ActiveFrame::TuneSingle(f) => finish_tune_single(f, out),
        ActiveFrame::TuneDiff(f) => finish_tune_diff(f, out),
        ActiveFrame::BusDiag(f) => finish_bus_diag(f, out),
        ActiveFrame::Legalize(f) => finish_legalize(f, out),
        ActiveFrame::BusPlan(f) => finish_bus_plan(f, out),
        ActiveFrame::TuneBus(f) => finish_tune_bus(f, out),
        ActiveFrame::MnaSim(builder) => builder.execute_and_write(out),
        ActiveFrame::SiPiAudit(builder) => builder.execute_and_write(out),
    }
    true
}
