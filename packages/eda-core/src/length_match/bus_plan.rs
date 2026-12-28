use super::geometry::{isqrt_floor_u128, polyline_length_bounds_nm};
use super::stackup::{
    compute_route_delay_fs, DelayBoundsFs, FixedCopperRun, FixedViaTransition, LayerStackupTiming,
    TuneRejectV2,
};
use super::types::{TuneReject, TuningZone};
use crate::si_pi_audit::DiffPairAuditResult;
use crate::{BoundsNm, PointNm};
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetDelaySpec {
    ExplicitFs { target_fs: i128, tol_fs: i128 },
    AutoSlowestLane { headroom_fs: i128, tol_fs: i128 },
    RelativeToReference {
        ref_lane_index: usize,
        offset_fs: i128,
        tol_fs: i128,
    },
}

#[derive(Debug, Clone)]
pub struct SharedCavityRegion {
    pub region_id: usize,
    pub layer: i32,
    pub bounds: BoundsNm,
    pub static_obstacles: Vec<BoundsNm>,
    /// Indices into `BusDelayTuneRequest.lanes` directly bordering this cavity (len == 1 or 2).
    pub neighbor_lanes: Vec<usize>,
}

#[derive(Debug, Clone)]
pub enum BusLaneTuneKind {
    Single {
        net: String,
        start: PointNm,
        end: PointNm,
        fixed_runs: Vec<FixedCopperRun>,
        fixed_vias: Vec<FixedViaTransition>,
    },
    DiffPair {
        pair_name: String,
        pos_net: String,
        neg_net: String,
        pos_start: PointNm,
        pos_end: PointNm,
        neg_start: PointNm,
        neg_end: PointNm,
        pos_fixed_runs: Vec<FixedCopperRun>,
        neg_fixed_runs: Vec<FixedCopperRun>,
        pos_fixed_vias: Vec<FixedViaTransition>,
        neg_fixed_vias: Vec<FixedViaTransition>,
        max_intra_skew_fs: i128,
        min_edge_gap_mm: f64,
        max_edge_gap_mm: f64,
        min_parallel_ratio: f64,
        max_uncoupled_span_mm: Option<f64>,
    },
}

#[derive(Debug, Clone)]
pub struct BusTuneLaneSpec {
    pub lane_id: String,
    pub tune_layer: i32,
    pub ref_plane_id: i32,
    pub width_nm: i64,
    pub self_gap_nm: i64,
    pub miter_nm: i64,
    pub step_nm: i64,
    pub height_step_nm: i64,
    pub kind: BusLaneTuneKind,
}

#[derive(Debug, Clone)]
pub struct BusDelayTuneRequest {
    pub group_name: String,
    pub stackup: LayerStackupTiming,
    pub target: TargetDelaySpec,
    pub inter_lane_clearance_nm: i64,
    pub obstacle_clearance_nm: i64,
    pub lanes: Vec<BusTuneLaneSpec>,
    pub regions: Vec<SharedCavityRegion>,
    pub max_candidates_per_lane: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CavitySplitMode {
    Exclusive { owner_lane: usize },
    TransverseYFence { fence_y_nm: i64, guard_nm: i64 },
    LongitudinalXFence { cut_x_nm: i64, guard_nm: i64 },
}

#[derive(Debug, Clone)]
pub struct RegionAllocation {
    pub region_id: usize,
    pub capacity_fs: i128,
    pub allocated_by_lane_fs: Vec<(usize, i128)>,
    pub split_mode: CavitySplitMode,
}

#[derive(Debug, Clone)]
pub struct SlotBudgetPlan {
    pub target_delay_fs: i128,
    pub tol_fs: i128,
    pub peak_utilization_permille: u32,
    pub allocations: Vec<RegionAllocation>,
    pub exclusive_zones: Vec<TuningZone>,
    pub required_ext_nm: Vec<i128>,
}

#[derive(Debug, Clone)]
pub struct TunedBusLaneOutput {
    pub lane_id: String,
    pub pos_points: Vec<PointNm>,
    pub neg_points: Option<Vec<PointNm>>,
    pub achieved_delay: DelayBoundsFs,
    pub bumps_placed: usize,
    pub diff_audit: Option<DiffPairAuditResult>,
}

#[derive(Debug, Clone)]
pub struct BusDelayTuneResult {
    pub slot_plan: SlotBudgetPlan,
    pub lanes: Vec<TunedBusLaneOutput>,
    pub max_group_skew_fs: i128,
}

// --- Pure `std` Dinic Max-Flow (`i128` capacities) ---

#[derive(Clone)]
struct DinicEdge {
    to: usize,
    rev: usize,
    cap: i128,
}

struct DinicGraph {
    adj: Vec<Vec<DinicEdge>>,
    level: Vec<i32>,
    iter: Vec<usize>,
}

impl DinicGraph {
    fn new(n: usize) -> Self {
        Self {
            adj: vec![Vec::new(); n],
            level: vec![-1; n],
            iter: vec![0; n],
        }
    }

    fn add_edge(&mut self, from: usize, to: usize, cap: i128) -> (usize, usize) {
        let f_idx = self.adj[from].len();
        let t_idx = self.adj[to].len();
        self.adj[from].push(DinicEdge { to, rev: t_idx, cap });
        self.adj[to].push(DinicEdge { to: from, rev: f_idx, cap: 0 });
        (from, f_idx)
    }

    fn bfs(&mut self, s: usize, t: usize) -> bool {
        self.level.fill(-1);
        let mut q = VecDeque::new();
        self.level[s] = 0;
        q.push_back(s);
        while let Some(u) = q.pop_front() {
            for e in &self.adj[u] {
                if e.cap > 0 && self.level[e.to] < 0 {
                    self.level[e.to] = self.level[u] + 1;
                    q.push_back(e.to);
                }
            }
        }
        self.level[t] >= 0
    }

    fn dfs(&mut self, u: usize, t: usize, pushed: i128) -> i128 {
        if u == t || pushed == 0 {
            return pushed;
        }
        while self.iter[u] < self.adj[u].len() {
            let idx = self.iter[u];
            let (to, rev, cap) = {
                let e = &self.adj[u][idx];
                (e.to, e.rev, e.cap)
            };
            if cap > 0 && self.level[to] == self.level[u] + 1 {
                let tr = self.dfs(to, t, pushed.min(cap));
                if tr > 0 {
                    self.adj[u][idx].cap -= tr;
                    self.adj[to][rev].cap += tr;
                    return tr;
                }
            }
            self.iter[u] += 1;
        }
        0
    }

    fn max_flow(&mut self, s: usize, t: usize) -> i128 {
        let mut flow = 0i128;
        while self.bfs(s, t) {
            self.iter.fill(0);
            loop {
                let pushed = self.dfs(s, t, i128::MAX / 4);
                if pushed == 0 {
                    break;
                }
                flow += pushed;
            }
        }
        flow
    }

    fn reachable_from(&self, s: usize) -> Vec<bool> {
        let mut vis = vec![false; self.adj.len()];
        let mut q = VecDeque::new();
        vis[s] = true;
        q.push_back(s);
        while let Some(u) = q.pop_front() {
            for e in &self.adj[u] {
                if e.cap > 0 && !vis[e.to] {
                    vis[e.to] = true;
                    q.push_back(e.to);
                }
            }
        }
        vis
    }
}

/// Pure-integer conservative miter loss `ceil((8 - 4*sqrt(2)) * m)` in nm.
#[inline]
fn miter_loss_ceil_nm(m: i64) -> i128 {
    let m128 = i128::from(m.max(0));
    let sq = 32u128 * (m128 as u128) * (m128 as u128);
    let floor_4sqrt2_m = isqrt_floor_u128(sq) as i128;
    8 * m128 - floor_4sqrt2_m
}

#[derive(Clone, Copy)]
struct LaneGeomInfo {
    is_horizontal: bool,
    span_lo: i64,
    span_hi: i64,
    /// Outer copper envelope perpendicular to lane axis: `[perp_bot_edge, perp_top_edge]`.
    perp_bot_edge: i64,
    perp_top_edge: i64,
    center_lo: i64,
    center_hi: i64,
    min_h_nm: i64,
    min_bump_w_nm: i64,
    pitch_min_nm: i64,
    margin_nm: i64,
    miter_loss_nm: i128,
}

fn lane_geom_info(lane: &BusTuneLaneSpec) -> Result<LaneGeomInfo, TuneRejectV2> {
    if lane.width_nm <= 0 || lane.self_gap_nm <= 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
            "non-positive lane width/self_gap".into(),
        )));
    }
    let hw = lane.width_nm / 2;
    let m = lane.miter_nm.max(50_000);
    let pitch_min = lane.width_nm + lane.self_gap_nm;
    let min_bump_w = (4 * m).max(3 * m + pitch_min);
    let min_h = (2 * m).max(pitch_min);
    let margin = pitch_min.max(100_000);
    let miter_loss = miter_loss_ceil_nm(m);

    match &lane.kind {
        BusLaneTuneKind::Single { start, end, .. } => {
            let is_h = start.y_nm == end.y_nm && start.x_nm != end.x_nm;
            let is_v = start.x_nm == end.x_nm && start.y_nm != end.y_nm;
            if !is_h && !is_v {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "V2 bus lane span must be axis-aligned H or V".into(),
                )));
            }
            let (s_lo, s_hi, c) = if is_h {
                (start.x_nm.min(end.x_nm), start.x_nm.max(end.x_nm), start.y_nm)
            } else {
                (start.y_nm.min(end.y_nm), start.y_nm.max(end.y_nm), start.x_nm)
            };
            Ok(LaneGeomInfo {
                is_horizontal: is_h,
                span_lo: s_lo,
                span_hi: s_hi,
                perp_bot_edge: c - hw,
                perp_top_edge: c + hw,
                center_lo: c,
                center_hi: c,
                min_h_nm: min_h,
                min_bump_w_nm: min_bump_w,
                pitch_min_nm: pitch_min,
                margin_nm: margin,
                miter_loss_nm: miter_loss,
            })
        }
        BusLaneTuneKind::DiffPair {
            pos_start,
            pos_end,
            neg_start,
            neg_end,
            ..
        } => {
            let is_h = pos_start.y_nm == pos_end.y_nm
                && neg_start.y_nm == neg_end.y_nm
                && pos_start.x_nm == neg_start.x_nm
                && pos_end.x_nm == neg_end.x_nm
                && pos_start.x_nm != pos_end.x_nm
                && pos_start.y_nm != neg_start.y_nm;
            let is_v = pos_start.x_nm == pos_end.x_nm
                && neg_start.x_nm == neg_end.x_nm
                && pos_start.y_nm == neg_start.y_nm
                && pos_end.y_nm == neg_end.y_nm
                && pos_start.y_nm != pos_end.y_nm
                && pos_start.x_nm != neg_start.x_nm;
            if !is_h && !is_v {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "V2 diff-pair lane requires aligned parallel H or V spans".into(),
                )));
            }
            let (s_lo, s_hi, c_lo, c_hi) = if is_h {
                (
                    pos_start.x_nm.min(pos_end.x_nm),
                    pos_start.x_nm.max(pos_end.x_nm),
                    pos_start.y_nm.min(neg_start.y_nm),
                    pos_start.y_nm.max(neg_start.y_nm),
                )
            } else {
                (
                    pos_start.y_nm.min(pos_end.y_nm),
                    pos_start.y_nm.max(pos_end.y_nm),
                    pos_start.x_nm.min(neg_start.x_nm),
                    pos_start.x_nm.max(neg_start.x_nm),
                )
            };
            let pair_p = c_hi - c_lo;
            let m_out = m + ((pair_p as f64) * (2.0 - std::f64::consts::SQRT_2)).floor() as i64;
            let diff_min_h = (m + m_out + 50_000).max(pair_p + pitch_min);
            Ok(LaneGeomInfo {
                is_horizontal: is_h,
                span_lo: s_lo,
                span_hi: s_hi,
                perp_bot_edge: c_lo - hw,
                perp_top_edge: c_hi + hw,
                center_lo: c_lo,
                center_hi: c_hi,
                min_h_nm: diff_min_h,
                min_bump_w_nm: (2 * m + 50_000).max(pitch_min) + 2 * pair_p + 2 * m_out,
                pitch_min_nm: pitch_min,
                margin_nm: (pair_p + m_out + pitch_min).max(200_000),
                miter_loss_nm: miter_loss_ceil_nm(m),
            })
        }
    }
}

fn lane_baseline_delay_fs(
    lane: &BusTuneLaneSpec,
    stackup: &LayerStackupTiming,
) -> Result<(DelayBoundsFs, Option<DelayBoundsFs>), TuneRejectV2> {
    let _ = stackup
        .layers
        .get(&lane.tune_layer)
        .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
    match &lane.kind {
        BusLaneTuneKind::Single {
            start,
            end,
            fixed_runs,
            fixed_vias,
            ..
        } => {
            let (sl, sh) = polyline_length_bounds_nm(&[*start, *end]);
            let mut runs = Vec::with_capacity(fixed_runs.len() + 1);
            runs.push(FixedCopperRun {
                layer: lane.tune_layer,
                len_lo_nm: sl,
                len_hi_nm: sh,
            });
            runs.extend_from_slice(fixed_runs);
            let d = compute_route_delay_fs(&runs, fixed_vias, stackup)?;
            Ok((d, None))
        }
        BusLaneTuneKind::DiffPair {
            pos_start,
            pos_end,
            neg_start,
            neg_end,
            pos_fixed_runs,
            neg_fixed_runs,
            pos_fixed_vias,
            neg_fixed_vias,
            ..
        } => {
            let (pl, ph) = polyline_length_bounds_nm(&[*pos_start, *pos_end]);
            let (nl, nh) = polyline_length_bounds_nm(&[*neg_start, *neg_end]);
            let mut pr = Vec::with_capacity(pos_fixed_runs.len() + 1);
            pr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: pl, len_hi_nm: ph });
            pr.extend_from_slice(pos_fixed_runs);
            let mut nr = Vec::with_capacity(neg_fixed_runs.len() + 1);
            nr.push(FixedCopperRun { layer: lane.tune_layer, len_lo_nm: nl, len_hi_nm: nh });
            nr.extend_from_slice(neg_fixed_runs);
            let pd = compute_route_delay_fs(&pr, pos_fixed_vias, stackup)?;
            let nd = compute_route_delay_fs(&nr, neg_fixed_vias, stackup)?;
            Ok((pd, Some(nd)))
        }
    }
}

/// Conservative integer cavity capacity `Cap_i` in femtoseconds (Fang–Guo Eq. 2),
/// accounting for inter-lane guard, static obstacle slices, and non-convex `h_min` dead-zone.
fn estimate_region_capacity_fs(
    region: &SharedCavityRegion,
    lanes: &[BusTuneLaneSpec],
    geoms: &[LaneGeomInfo],
    req: &BusDelayTuneRequest,
) -> Result<i128, TuneRejectV2> {
    if region.neighbor_lanes.is_empty() {
        return Ok(0);
    }
    let layer_entry = req
        .stackup
        .layers
        .get(&region.layer)
        .ok_or(TuneRejectV2::MissingStackupLayer(region.layer))?;

    // Check against the tightest bordering lane (or 2 bordering lanes)
    let first_idx = region.neighbor_lanes[0];
    let g0 = geoms[first_idx];
    let is_h = g0.is_horizontal;

    let (reg_par_lo, reg_par_hi, reg_perp_lo, reg_perp_hi) = if is_h {
        (
            region.bounds.min_x_nm,
            region.bounds.max_x_nm,
            region.bounds.min_y_nm,
            region.bounds.max_y_nm,
        )
    } else {
        (
            region.bounds.min_y_nm,
            region.bounds.max_y_nm,
            region.bounds.min_x_nm,
            region.bounds.max_x_nm,
        )
    };

    // Determine usable perpendicular depth H_avail inside region
    let (perp_usable_lo, perp_usable_hi, ref_geom) = if region.neighbor_lanes.len() == 1 {
        let l0 = &lanes[first_idx];
        // Determine whether region sits above or below lane `first_idx`
        let above = reg_perp_hi > g0.center_hi;
        let (ulo, uhi) = if above {
            (g0.perp_top_edge, reg_perp_hi - l0.width_nm / 2 - req.inter_lane_clearance_nm.min(req.obstacle_clearance_nm))
        } else {
            (reg_perp_lo + l0.width_nm / 2 + req.inter_lane_clearance_nm.min(req.obstacle_clearance_nm), g0.perp_bot_edge)
        };
        // Note: outer boundary of 1-neighbor cavity allows copper up to region edge inset by width/2 + guard
        let (ulo_c, uhi_c) = if above {
            (g0.perp_top_edge, reg_perp_hi - req.inter_lane_clearance_nm)
        } else {
            (reg_perp_lo + req.inter_lane_clearance_nm, g0.perp_bot_edge)
        };
        (ulo.min(ulo_c), uhi.max(uhi_c), g0)
    } else {
        let a = region.neighbor_lanes[0];
        let b = region.neighbor_lanes[1];
        let (lo_i, hi_i) = if geoms[a].center_lo <= geoms[b].center_lo { (a, b) } else { (b, a) };
        let ulo = geoms[lo_i].perp_top_edge;
        let uhi = geoms[hi_i].perp_bot_edge - req.inter_lane_clearance_nm;
        let rg = if geoms[lo_i].min_h_nm >= geoms[hi_i].min_h_nm {
            geoms[lo_i]
        } else {
            geoms[hi_i]
        };
        (ulo, uhi, rg)
    };

    // Intersect along-span range with bordering lanes' usable bump window
    let mut par_lo = reg_par_lo;
    let mut par_hi = reg_par_hi;
    for &li in &region.neighbor_lanes {
        let gl = geoms[li];
        par_lo = par_lo.max(gl.span_lo + gl.margin_nm);
        par_hi = par_hi.min(gl.span_hi - gl.margin_nm);
    }
    if par_hi <= par_lo || perp_usable_hi <= perp_usable_lo {
        return Ok(0);
    }

    // Partition along-span [par_lo, par_hi] by static obstacle edges to compute exact piece-wise height
    let mut cuts = vec![par_lo, par_hi];
    let obs_pad = lanes[first_idx].width_nm / 2 + req.obstacle_clearance_nm;
    for obs in &region.static_obstacles {
        let (o_lo, o_hi) = if is_h {
            (obs.min_x_nm - obs_pad, obs.max_x_nm + obs_pad)
        } else {
            (obs.min_y_nm - obs_pad, obs.max_y_nm + obs_pad)
        };
        if o_lo > par_lo && o_lo < par_hi {
            cuts.push(o_lo);
        }
        if o_hi > par_lo && o_hi < par_hi {
            cuts.push(o_hi);
        }
    }
    cuts.sort_unstable();
    cuts.dedup();

    let mut total_ext_nm: i128 = 0;
    for w in cuts.windows(2) {
        let seg_lo = w[0];
        let seg_hi = w[1];
        let seg_w = seg_hi - seg_lo;
        if seg_w < ref_geom.min_bump_w_nm {
            continue;
        }
        let mut h_avail = perp_usable_hi - perp_usable_lo;
        // Shrink h_avail by any static obstacle overlapping this x-slice
        for obs in &region.static_obstacles {
            let (ox_lo, ox_hi, oy_lo, oy_hi) = if is_h {
                (obs.min_x_nm - obs_pad, obs.max_x_nm + obs_pad, obs.min_y_nm, obs.max_y_nm)
            } else {
                (obs.min_y_nm - obs_pad, obs.max_y_nm + obs_pad, obs.min_x_nm, obs.max_x_nm)
            };
            if ox_hi > seg_lo && ox_lo < seg_hi {
                // Compute clearance from the bordering lane's edge to obstacle
                let best_side = if region.neighbor_lanes.len() == 1 {
                    let above = reg_perp_hi > g0.center_hi;
                    if above {
                        (oy_lo - obs_pad - g0.center_hi).max(0)
                    } else {
                        (g0.center_lo - (oy_hi + obs_pad)).max(0)
                    }
                } else {
                    let lo_side = (oy_lo - obs_pad - perp_usable_lo).max(0);
                    let hi_side = (perp_usable_hi - (oy_hi + obs_pad)).max(0);
                    lo_side.max(hi_side)
                };
                h_avail = h_avail.min(best_side);
            }
        }
        if h_avail < ref_geom.min_h_nm {
            continue; // Dead-zone: cannot fit even a single legal 45-deg U-bump
        }
        let n_b = (seg_w + ref_geom.pitch_min_nm) / (ref_geom.min_bump_w_nm + ref_geom.pitch_min_nm);
        if n_b <= 0 {
            continue;
        }
        let gain_per_bump = (2 * i128::from(h_avail) - ref_geom.miter_loss_nm).max(0);
        total_ext_nm += i128::from(n_b) * gain_per_bump;
    }

    Ok((total_ext_nm * i128::from(layer_entry.delay_lo_fs_per_mm)) / 1_000_000)
}

/// Stage 1: Compute baseline delays, solve 10-round parametric bipartite Dinic Max-Flow (Eq. 1-4),
/// and partition pairwise-disjoint exclusive `TuningZone`s (Exclusive / Y-Fence / X-Fence).
pub fn plan_bus_slot_budgets(req: &BusDelayTuneRequest) -> Result<SlotBudgetPlan, TuneRejectV2> {
    let m = req.lanes.len();
    if m == 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry("empty bus delay group".into())));
    }

    let mut geoms = Vec::with_capacity(m);
    let mut base_delays = Vec::with_capacity(m);
    let mut lane_rates_lo = Vec::with_capacity(m);
    let mut lane_rates_hi = Vec::with_capacity(m);

    for lane in &req.lanes {
        geoms.push(lane_geom_info(lane)?);
        let entry = req
            .stackup
            .layers
            .get(&lane.tune_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(lane.tune_layer))?;
        lane_rates_lo.push(entry.delay_lo_fs_per_mm);
        lane_rates_hi.push(entry.delay_hi_fs_per_mm);
        let (d_pos, d_neg_opt) = lane_baseline_delay_fs(lane, &req.stackup)?;
        let eff = if let Some(d_neg) = d_neg_opt {
            DelayBoundsFs {
                lo_fs: d_pos.lo_fs.min(d_neg.lo_fs),
                hi_fs: d_pos.hi_fs.max(d_neg.hi_fs),
            }
        } else {
            d_pos
        };
        base_delays.push(eff);
    }

    let (target_delay_fs, tol_fs) = match req.target {
        TargetDelaySpec::ExplicitFs { target_fs, tol_fs } => (target_fs, tol_fs),
        TargetDelaySpec::AutoSlowestLane { headroom_fs, tol_fs } => {
            let slowest = base_delays.iter().map(|d| d.hi_fs).max().unwrap_or(0);
            (slowest + headroom_fs, tol_fs)
        }
        TargetDelaySpec::RelativeToReference {
            ref_lane_index,
            offset_fs,
            tol_fs,
        } => {
            if ref_lane_index >= m {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "ref_lane_index out of range".into(),
                )));
            }
            (base_delays[ref_lane_index].hi_fs + offset_fs, tol_fs)
        }
    };
    if tol_fs < 0 {
        return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry("negative tol_fs".into())));
    }

    let mut req_fs = vec![0i128; m];
    let mut required_ext_nm = vec![0i128; m];
    for j in 0..m {
        if base_delays[j].lo_fs > target_delay_fs + tol_fs {
            return Err(TuneRejectV2::Base(TuneReject::AlreadyOverTarget));
        }
        if base_delays[j].lo_fs >= target_delay_fs - tol_fs
            && base_delays[j].hi_fs <= target_delay_fs + tol_fs
        {
            req_fs[j] = 0;
            required_ext_nm[j] = 0;
        } else {
            let base_mid = (base_delays[j].lo_fs + base_delays[j].hi_fs) / 2;
            let need = (target_delay_fs - base_mid).max(0);
            req_fs[j] = need;
            let rate = i128::from(lane_rates_lo[j].max(1));
            required_ext_nm[j] = (need * 1_000_000) / rate;
        }
    }

    let r_cnt = req.regions.len();
    let mut caps_fs = Vec::with_capacity(r_cnt);
    for reg in &req.regions {
        for &li in &reg.neighbor_lanes {
            if li >= m {
                return Err(TuneRejectV2::Base(TuneReject::InvalidGeometry(
                    "region neighbor lane index out of bounds".into(),
                )));
            }
        }
        caps_fs.push(estimate_region_capacity_fs(reg, &req.lanes, &geoms, req)?);
    }

    let total_req: i128 = req_fs.iter().sum();
    let s_node = 0usize;
    let r_base = 1usize;
    let l_base = 1 + r_cnt;
    let t_node = 1 + r_cnt + m;
    let n_nodes = t_node + 1;

    let build_and_solve = |alpha_permille: u32| -> (i128, DinicGraph, Vec<Vec<(usize, usize, usize)>>) {
        let mut g = DinicGraph::new(n_nodes);
        let mut rl_edges: Vec<Vec<(usize, usize, usize)>> = vec![Vec::new(); r_cnt];
        for (i, reg) in req.regions.iter().enumerate() {
            let scaled_cap = (caps_fs[i] * i128::from(alpha_permille)) / 1000;
            if scaled_cap > 0 {
                g.add_edge(s_node, r_base + i, scaled_cap);
                for &j in &reg.neighbor_lanes {
                    if req_fs[j] > 0 && req.lanes[j].tune_layer == reg.layer {
                        let (u, eidx) = g.add_edge(r_base + i, l_base + j, scaled_cap.min(req_fs[j]));
                        rl_edges[i].push((j, u, eidx));
                    }
                }
            }
        }
        for j in 0..m {
            if req_fs[j] > 0 {
                g.add_edge(l_base + j, t_node, req_fs[j]);
            }
        }
        let flow = g.max_flow(s_node, t_node);
        (flow, g, rl_edges)
    };

    let (peak_util, flow_matrix) = if total_req == 0 {
        (0u32, vec![Vec::new(); r_cnt])
    } else {
        let (max_f, g_full, _) = build_and_solve(1000);
        if max_f < total_req {
            // Exact Hall Min-Cut certificate from residual reachability
            let reach = g_full.reachable_from(s_node);
            let mut deficient_lanes = Vec::new();
            for j in 0..m {
                if req_fs[j] > 0 {
                    // Remaining capacity on edge (l_base + j -> t_node)
                    let rem = g_full.adj[l_base + j]
                        .iter()
                        .find(|e| e.to == t_node)
                        .map_or(0, |e| e.cap);
                    if rem > 0 {
                        deficient_lanes.push(req.lanes[j].lane_id.clone());
                    }
                }
            }
            let mut saturated_regions = Vec::new();
            for (i, reg) in req.regions.iter().enumerate() {
                if !reach[r_base + i]
                    && reg.neighbor_lanes.iter().any(|&j| !reach[l_base + j] && req_fs[j] > 0)
                {
                    saturated_regions.push(reg.region_id);
                }
            }
            return Err(TuneRejectV2::SlotBudgetInfeasible {
                deficient_lanes,
                saturated_regions,
                total_deficit_fs: total_req - max_f,
            });
        }

        // 10-round parametric binary search for minimum peak region utilization alpha* in [1, 1000]
        let mut lo = 1u32;
        let mut hi = 1000u32;
        for _ in 0..10 {
            if lo >= hi {
                break;
            }
            let mid = (lo + hi) / 2;
            let (f_mid, _, _) = build_and_solve(mid);
            if f_mid >= total_req {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        let (_, g_opt, rl_edges) = build_and_solve(hi);
        let mut allocs = vec![Vec::new(); r_cnt];
        for i in 0..r_cnt {
            for &(j, u, eidx) in &rl_edges[i] {
                let rev_idx = g_opt.adj[u][eidx].rev;
                let rev_to = g_opt.adj[u][eidx].to;
                let pushed = g_opt.adj[rev_to][rev_idx].cap;
                if pushed > 0 {
                    allocs[i].push((j, pushed));
                }
            }
        }
        (hi, allocs)
    };

    // Build initial minimal tight TuningZones around each lane's baseline copper envelope
    let mut zones: Vec<TuningZone> = (0..m)
        .map(|j| {
            let l = &req.lanes[j];
            let g = geoms[j];
            let b = if g.is_horizontal {
                BoundsNm {
                    min_x_nm: g.span_lo - l.width_nm / 2,
                    min_y_nm: g.perp_bot_edge,
                    max_x_nm: g.span_hi + l.width_nm / 2,
                    max_y_nm: g.perp_top_edge,
                }
            } else {
                BoundsNm {
                    min_x_nm: g.perp_bot_edge,
                    min_y_nm: g.span_lo - l.width_nm / 2,
                    max_x_nm: g.perp_top_edge,
                    max_y_nm: g.span_hi + l.width_nm / 2,
                }
            };
            TuningZone {
                bounds: b,
                layer: l.tune_layer,
                ref_plane_id: l.ref_plane_id,
                width_nm: l.width_nm,
                self_gap_nm: l.self_gap_nm,
                obstacle_clearance_nm: req.obstacle_clearance_nm,
                miter_nm: l.miter_nm,
                step_nm: l.step_nm,
                height_step_nm: l.height_step_nm,
                obstacles: Vec::new(),
            }
        })
        .collect();

    // 3-Mode deterministic physical geometry partitioning into pairwise-disjoint exclusive zones
    let c_inter = req.inter_lane_clearance_nm.max(0);
    let mut allocations = Vec::with_capacity(r_cnt);

    for (i, reg) in req.regions.iter().enumerate() {
        let flows = &flow_matrix[i];
        let is_h = reg
            .neighbor_lanes
            .first()
            .map_or(true, |&li| geoms[li].is_horizontal);

        let split_mode = if flows.len() <= 1 {
            // Mode A: Exclusive cavity ownership (or unused cavity)
            let owner = flows
                .first()
                .map(|&(li, _)| li)
                .or_else(|| reg.neighbor_lanes.first().copied())
                .unwrap_or(0);
            if let Some(&(own_li, flow_val)) = flows.first() {
                if flow_val > 0 {
                    let g_own = geoms[own_li];
                    if reg.neighbor_lanes.len() == 1 {
                        if is_h {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                        } else {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                        }
                    } else {
                        let other = if reg.neighbor_lanes[0] == own_li {
                            reg.neighbor_lanes[1]
                        } else {
                            reg.neighbor_lanes[0]
                        };
                        let g_oth = geoms[other];
                        if is_h {
                            zones[own_li].bounds.min_x_nm = zones[own_li].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                            zones[own_li].bounds.max_x_nm = zones[own_li].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                            if g_own.center_lo > g_oth.center_lo {
                                // Owner is upper lane -> extends down to other's top edge + c_inter
                                zones[own_li].bounds.min_y_nm =
                                    zones[own_li].bounds.min_y_nm.min(g_oth.perp_top_edge + c_inter);
                            } else {
                                // Owner is lower lane -> extends up to other's bottom edge - c_inter
                                zones[own_li].bounds.max_y_nm =
                                    zones[own_li].bounds.max_y_nm.max(g_oth.perp_bot_edge - c_inter);
                            }
                        } else {
                            zones[own_li].bounds.min_y_nm = zones[own_li].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                            zones[own_li].bounds.max_y_nm = zones[own_li].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                            if g_own.center_lo > g_oth.center_lo {
                                zones[own_li].bounds.min_x_nm =
                                    zones[own_li].bounds.min_x_nm.min(g_oth.perp_top_edge + c_inter);
                            } else {
                                zones[own_li].bounds.max_x_nm =
                                    zones[own_li].bounds.max_x_nm.max(g_oth.perp_bot_edge - c_inter);
                            }
                        }
                    }
                    zones[own_li].obstacles.extend_from_slice(&reg.static_obstacles);
                }
            }
            CavitySplitMode::Exclusive { owner_lane: owner }
        } else {
            // Both neighboring lanes received positive flow in this shared cavity!
            let (l_a, f_a) = flows[0];
            let (l_b, f_b) = flows[1];
            let ((lo_l, f_lo), (hi_l, f_hi)) = if geoms[l_a].center_lo <= geoms[l_b].center_lo {
                ((l_a, f_a), (l_b, f_b))
            } else {
                ((l_b, f_b), (l_a, f_a))
            };
            let g_lo = geoms[lo_l];
            let g_hi = geoms[hi_l];
            let h_avail = g_hi.perp_bot_edge - g_lo.perp_top_edge - c_inter;
            let h_step = req.lanes[lo_l].height_step_nm.max(50_000);

            if h_avail >= g_lo.min_h_nm + g_hi.min_h_nm {
                // Mode B: Transverse Fence (vertical height split with full c_inter guard band)
                let surplus = h_avail - g_lo.min_h_nm - g_hi.min_h_nm;
                let share_lo = ((i128::from(surplus) * f_lo) / (f_lo + f_hi).max(1)) as i64;
                let h_lo = (g_lo.min_h_nm + (share_lo / h_step) * h_step)
                    .clamp(g_lo.min_h_nm, h_avail - g_hi.min_h_nm);
                let lo_max = g_lo.perp_top_edge + h_lo;
                let hi_min = lo_max + c_inter;
                let fence = lo_max + (c_inter + 1) / 2;
                if is_h {
                    zones[lo_l].bounds.min_x_nm = zones[lo_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(lo_max);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[hi_l].bounds.max_x_nm = zones[hi_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(hi_min);
                } else {
                    zones[lo_l].bounds.min_y_nm = zones[lo_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(lo_max);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[hi_l].bounds.max_y_nm = zones[hi_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(hi_min);
                }
                zones[lo_l].obstacles.extend_from_slice(&reg.static_obstacles);
                zones[hi_l].obstacles.extend_from_slice(&reg.static_obstacles);
                CavitySplitMode::TransverseYFence {
                    fence_y_nm: fence,
                    guard_nm: c_inter,
                }
            } else {
                // Mode C: Longitudinal X-Fence (virtual opposite-half obstacle boxes)
                let (p_lo, p_hi) = if is_h {
                    (reg.bounds.min_x_nm.max(g_lo.span_lo), reg.bounds.max_x_nm.min(g_lo.span_hi))
                } else {
                    (reg.bounds.min_y_nm.max(g_lo.span_lo), reg.bounds.max_y_nm.min(g_lo.span_hi))
                };
                let step = req.lanes[lo_l].step_nm.max(50_000);
                let raw_cut = p_lo + (((i128::from(p_hi - p_lo) * f_lo) / (f_lo + f_hi).max(1)) as i64);
                let cut = p_lo + (((raw_cut - p_lo) / step) * step).clamp(step, (p_hi - p_lo - step).max(0));
                let obs_clr = req.obstacle_clearance_nm.max(0);
                let half_gap_lo = ((c_inter + 1) / 2 - obs_clr).max(0);
                let half_gap_hi = (c_inter / 2 - obs_clr).max(0);
                if is_h {
                    zones[lo_l].bounds.min_x_nm = zones[lo_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(g_hi.perp_bot_edge - c_inter);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(reg.bounds.min_x_nm);
                    zones[hi_l].bounds.max_x_nm = zones[hi_l].bounds.max_x_nm.max(reg.bounds.max_x_nm);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(g_lo.perp_top_edge + c_inter);
                    // Virtual barrier blocking lo_l bumps on right half [cut - half_gap_lo, max_x]
                    zones[lo_l].obstacles.push(BoundsNm {
                        min_x_nm: cut - half_gap_lo,
                        min_y_nm: g_lo.perp_top_edge + obs_clr,
                        max_x_nm: reg.bounds.max_x_nm,
                        max_y_nm: reg.bounds.max_y_nm,
                    });
                    // Virtual barrier blocking hi_l bumps on left half [min_x, cut + half_gap_hi]
                    zones[hi_l].obstacles.push(BoundsNm {
                        min_x_nm: reg.bounds.min_x_nm,
                        min_y_nm: reg.bounds.min_y_nm,
                        max_x_nm: cut + half_gap_hi,
                        max_y_nm: g_hi.perp_bot_edge - obs_clr,
                    });
                } else {
                    zones[lo_l].bounds.min_y_nm = zones[lo_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[lo_l].bounds.max_y_nm = zones[lo_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[lo_l].bounds.max_x_nm = zones[lo_l].bounds.max_x_nm.max(g_hi.perp_bot_edge - c_inter);
                    zones[hi_l].bounds.min_y_nm = zones[hi_l].bounds.min_y_nm.min(reg.bounds.min_y_nm);
                    zones[hi_l].bounds.max_y_nm = zones[hi_l].bounds.max_y_nm.max(reg.bounds.max_y_nm);
                    zones[hi_l].bounds.min_x_nm = zones[hi_l].bounds.min_x_nm.min(g_lo.perp_top_edge + c_inter);
                    zones[lo_l].obstacles.push(BoundsNm {
                        min_x_nm: g_lo.perp_top_edge + obs_clr,
                        min_y_nm: cut - half_gap_lo,
                        max_x_nm: reg.bounds.max_x_nm,
                        max_y_nm: reg.bounds.max_y_nm,
                    });
                    zones[hi_l].obstacles.push(BoundsNm {
                        min_x_nm: reg.bounds.min_x_nm,
                        min_y_nm: reg.bounds.min_y_nm,
                        max_x_nm: g_hi.perp_bot_edge - obs_clr,
                        max_y_nm: cut + half_gap_hi,
                    });
                }
                zones[lo_l].obstacles.extend_from_slice(&reg.static_obstacles);
                zones[hi_l].obstacles.extend_from_slice(&reg.static_obstacles);
                CavitySplitMode::LongitudinalXFence {
                    cut_x_nm: cut,
                    guard_nm: c_inter,
                }
            }
        };

        allocations.push(RegionAllocation {
            region_id: reg.region_id,
            capacity_fs: caps_fs[i],
            allocated_by_lane_fs: flows.clone(),
            split_mode,
        });
    }

    Ok(SlotBudgetPlan {
        target_delay_fs,
        tol_fs,
        peak_utilization_permille: peak_util,
        allocations,
        exclusive_zones: zones,
        required_ext_nm,
    })
}
