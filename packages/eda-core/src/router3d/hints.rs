use super::types::{Route3DRequest, RouteConnection, RouteHint3D};
use crate::voxel3d::VoxelGrid3D;
use crate::{BoundsNm, PointNm};

#[inline]
fn isqrt_floor_u128_r3d(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x = 1u128 << ((128 - n.leading_zeros()).div_ceil(2));
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

pub(super) struct NetHintView<'a> {
    pub(super) corridors: Vec<(usize, BoundsNm)>,
    pub(super) via_targets: Vec<PointNm>,
    /// `(layer_opt, bounds, is_lane_share)` where `is_lane_share == !allow_net.is_empty()`.
    pub(super) keepouts: Vec<(Option<usize>, BoundsNm, bool)>,
    pub(super) plan_corridors: Vec<(usize, BoundsNm, bool, u32)>,
    pub(super) layer_masks: Vec<(i64, i64, u64, u32)>,
    pub(super) via_corridors: Vec<(Option<usize>, Option<usize>, PointNm, i64, bool)>,
    axis_dx: i128,
    axis_dy: i128,
    axis_len: i128,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> NetHintView<'a> {
    #[cfg(test)]
    pub(super) fn for_net(grid: &VoxelGrid3D, net: &str, hints: &'a [RouteHint3D]) -> Self {
        let dummy = RouteConnection {
            id: net.to_string(),
            net: net.to_string(),
            from_layer: 1,
            to_layer: 1,
            from_pt: PointNm { x_nm: 0, y_nm: 0 },
            to_pt: PointNm { x_nm: 1, y_nm: 0 },
            from_bounds: BoundsNm { min_x_nm: 0, min_y_nm: 0, max_x_nm: 0, max_y_nm: 0 },
            to_bounds: BoundsNm { min_x_nm: 1, min_y_nm: 0, max_x_nm: 1, max_y_nm: 0 },
            priority: 0,
            width_nm: None,
            clearance_nm: None, via_hole_nm: None, via_diameter_nm: None,
        };
        Self::for_connection(grid, &dummy, hints)
    }

    pub(super) fn for_connection(grid: &VoxelGrid3D, conn: &RouteConnection, hints: &'a [RouteHint3D]) -> Self {
        let net = conn.net.as_str();
        let conn_id = conn.id.as_str();
        let matches_conn = |cid: &str| cid == conn_id || cid == net;
        let mut corridors = Vec::new();
        let mut via_targets = Vec::new();
        let mut keepouts = Vec::new();
        let mut plan_corridors = Vec::new();
        let mut layer_masks = Vec::new();
        let mut via_corridors = Vec::new();
        for h in hints {
            match h {
                RouteHint3D::Corridor { net: hn, layer, bounds } if hn == net => {
                    if *layer == 0 {
                        for z in 0..grid.layer_count() {
                            corridors.push((z, *bounds));
                        }
                    } else if let Some(z) = grid.layer_index(*layer) {
                        corridors.push((z, *bounds));
                    }
                }
                RouteHint3D::PreferVia { net: hn, x_nm, y_nm } if hn == net => {
                    via_targets.push(PointNm { x_nm: *x_nm, y_nm: *y_nm });
                }
                RouteHint3D::Keepout { layer, bounds, allow_net } => {
                    if allow_net.is_empty() || allow_net != net {
                        let z_opt = if *layer == 0 || *layer == 12 {
                            None
                        } else {
                            grid.layer_index(*layer)
                        };
                        if *layer == 0 || *layer == 12 || z_opt.is_some() {
                            keepouts.push((z_opt, *bounds, !allow_net.is_empty()));
                        }
                    }
                }
                RouteHint3D::PlanCorridor {
                    connection_id,
                    layer,
                    bounds,
                    hard,
                    penalty,
                } if matches_conn(connection_id) => {
                    if *layer == 0 {
                        for z in 0..grid.layer_count() {
                            plan_corridors.push((z, *bounds, *hard, *penalty));
                        }
                    } else if let Some(z) = grid.layer_index(*layer) {
                        plan_corridors.push((z, *bounds, *hard, *penalty));
                    }
                }
                RouteHint3D::LayerMask {
                    connection_id,
                    u_lo_nm,
                    u_hi_nm,
                    allowed_mask,
                    wrong_layer_penalty,
                } if matches_conn(connection_id) => {
                    layer_masks.push((*u_lo_nm, *u_hi_nm, *allowed_mask, *wrong_layer_penalty));
                }
                RouteHint3D::ViaCorridor {
                    connection_id,
                    x_nm,
                    y_nm,
                    from_layer,
                    to_layer,
                    radius_nm,
                    hard,
                    ..
                } if matches_conn(connection_id) => {
                    let fz = if *from_layer == 0 { None } else { grid.layer_index(*from_layer) };
                    let tz = if *to_layer == 0 { None } else { grid.layer_index(*to_layer) };
                    if (*from_layer == 0 || fz.is_some()) && (*to_layer == 0 || tz.is_some()) {
                        via_corridors.push((
                            fz,
                            tz,
                            PointNm { x_nm: *x_nm, y_nm: *y_nm },
                            (*radius_nm).max(grid.grid_nm),
                            *hard,
                        ));
                    }
                }
                _ => {}
            }
        }
        let dx = i128::from(conn.to_pt.x_nm) - i128::from(conn.from_pt.x_nm);
        let dy = i128::from(conn.to_pt.y_nm) - i128::from(conn.from_pt.y_nm);
        let len = isqrt_floor_u128_r3d((dx * dx + dy * dy) as u128) as i128;
        Self {
            corridors,
            via_targets,
            keepouts,
            plan_corridors,
            layer_masks,
            via_corridors,
            axis_dx: dx,
            axis_dy: dy,
            axis_len: len.max(1),
            _marker: std::marker::PhantomData,
        }
    }

    #[inline]
    fn route_u(&self, pt: PointNm) -> i64 {
        let dot = i128::from(pt.x_nm) * self.axis_dx + i128::from(pt.y_nm) * self.axis_dy;
        (dot / self.axis_len) as i64
    }

    #[inline]
    pub(super) fn in_corridor(&self, z: usize, pt: PointNm) -> bool {
        self.corridors.iter().any(|&(cz, b)| {
            cz == z
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    pub(super) fn in_plan_corridor(&self, z: usize, pt: PointNm) -> bool {
        self.plan_corridors.iter().any(|&(cz, b, _, _)| {
            cz == z
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    pub(super) fn has_hard_plan_corridor(&self) -> bool {
        self.plan_corridors.iter().any(|&(_, _, hard, _)| hard)
    }

    #[inline]
    pub(super) fn plan_corridor_outside_penalty(&self) -> u32 {
        self.plan_corridors
            .iter()
            .map(|&(_, _, _, pen)| pen)
            .min()
            .unwrap_or(0)
            .min(500)
    }

    #[inline]
    pub(super) fn layer_mask_penalty(&self, z: usize, pt: PointNm) -> Option<u32> {
        if self.layer_masks.is_empty() || z >= 64 {
            return Some(0);
        }
        let u = self.route_u(pt);
        let bit = 1u64 << z;
        let mut pen = 0u32;
        for &(u_lo, u_hi, mask, wrong_pen) in &self.layer_masks {
            if u >= u_lo && u <= u_hi && mask != 0 && (mask & bit) == 0 {
                if wrong_pen == u32::MAX {
                    return None;
                }
                pen = pen.saturating_add(wrong_pen.min(500));
            }
        }
        Some(pen)
    }

    #[inline]
    pub(super) fn in_keepout(&self, z: usize, pt: PointNm, in_endpoint_pad: bool) -> bool {
        self.keepouts.iter().any(|&(kz, b, is_lane_share)| {
            if is_lane_share && in_endpoint_pad {
                return false; // E7: lane-share keepout NEVER deadlocks start/goal pad escape
            }
            kz.map_or(true, |k| k == z)
                && pt.x_nm >= b.min_x_nm
                && pt.x_nm <= b.max_x_nm
                && pt.y_nm >= b.min_y_nm
                && pt.y_nm <= b.max_y_nm
        })
    }

    #[inline]
    pub(super) fn near_preferred_via(&self, pt: PointNm) -> bool {
        const RADIUS_SQ: i128 = 650_000i128 * 650_000i128;
        self.via_targets.iter().any(|v| {
            let dx = (pt.x_nm - v.x_nm) as i128;
            let dy = (pt.y_nm - v.y_nm) as i128;
            dx * dx + dy * dy <= RADIUS_SQ
        })
    }

    #[inline]
    pub(super) fn near_via_corridor(&self, z: usize, nz: usize, pt: PointNm) -> bool {
        self.via_corridors.iter().any(|&(fz, tz, c, rad, _)| {
            let layer_ok = match (fz, tz) {
                (Some(a), Some(b)) => (z == a && nz == b) || (z == b && nz == a),
                (Some(a), None) => z == a || nz == a,
                (None, Some(b)) => z == b || nz == b,
                (None, None) => true,
            };
            if !layer_ok {
                return false;
            }
            let dx = i128::from(pt.x_nm) - i128::from(c.x_nm);
            let dy = i128::from(pt.y_nm) - i128::from(c.y_nm);
            let r = i128::from(rad);
            dx * dx + dy * dy <= r * r
        })
    }

    #[inline]
    pub(super) fn near_any_via_corridor_xy(&self, pt: PointNm) -> bool {
        self.via_corridors.iter().any(|&(_, _, c, rad, _)| {
            let dx = i128::from(pt.x_nm) - i128::from(c.x_nm);
            let dy = i128::from(pt.y_nm) - i128::from(c.y_nm);
            let r = i128::from(rad);
            dx * dx + dy * dy <= r * r
        })
    }

    #[inline]
    pub(super) fn has_hard_via_corridor(&self) -> bool {
        self.via_corridors.iter().any(|&(_, _, _, _, hard)| hard)
    }
}


#[inline]
fn boxes_overlap(a: BoundsNm, b: BoundsNm) -> bool {
    a.min_x_nm <= b.max_x_nm
        && a.max_x_nm >= b.min_x_nm
        && a.min_y_nm <= b.max_y_nm
        && a.max_y_nm >= b.min_y_nm
}

#[inline]
fn inflate_box(b: BoundsNm, pad: i64) -> BoundsNm {
    BoundsNm {
        min_x_nm: b.min_x_nm.saturating_sub(pad),
        min_y_nm: b.min_y_nm.saturating_sub(pad),
        max_x_nm: b.max_x_nm.saturating_add(pad),
        max_y_nm: b.max_y_nm.saturating_add(pad),
    }
}

fn frame_origin_u_shift(plan: &crate::bus_plan::BusLayerPlan) -> i64 {
    let q = i128::from(crate::bus_plan::Q30_ONE);
    let num = i128::from(plan.frame.origin.x_nm) * i128::from(plan.frame.axis.dir_x_q30)
        + i128::from(plan.frame.origin.y_nm) * i128::from(plan.frame.axis.dir_y_q30);
    (num / q) as i64
}

/// Convert a solved `BusLayerPlan` into V2 `RouteHint3D` directives (`PlanCorridor`, `LayerMask`, `ViaCorridor`)
/// without needing a `Route3DRequest` (used by standalone `BUS_PLAN` IPC emission).
pub fn bus_plan_default_route_hints(plan: &crate::bus_plan::BusLayerPlan) -> Vec<RouteHint3D> {
    let mut hints = Vec::new();
    let u_shift = frame_origin_u_shift(plan);
    let via_rad = plan.frame.via_diameter_nm.max(plan.frame.grid_nm * 2);

    for lane in &plan.lanes {
        for run in &lane.runs {
            hints.push(RouteHint3D::PlanCorridor {
                connection_id: lane.lane_id.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
                hard: false,
                penalty: 40,
            });
            hints.push(RouteHint3D::LayerMask {
                connection_id: lane.lane_id.clone(),
                u_lo_nm: run.u_lo_nm.saturating_add(u_shift),
                u_hi_nm: run.u_hi_nm.saturating_add(u_shift),
                allowed_mask: lane.allowed_layer_mask,
                wrong_layer_penalty: 80,
            });
        }
        for &vi in &lane.via_indices {
            if let Some(va) = plan.vias.get(vi) {
                hints.push(RouteHint3D::ViaCorridor {
                    connection_id: lane.lane_id.clone(),
                    ordinal: va.ordinal,
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                    from_layer: va.from_layer,
                    to_layer: va.to_layer,
                    radius_nm: via_rad,
                    hard: false,
                });
            }
        }
    }
    hints
}

/// Convert a `BusLayerPlan` into `RouteHint3D` directives matched to `req.connections`.
/// Respects E7: any single-layer lane-share `Keepout` is clipped strictly outside every
/// connection's start/goal pad escape box (`bounds + trace_inflate_nm + grid_nm`) and outside
/// crossing zones, and never emits `layer == 0` or `layer == 12` keepouts.
pub fn bus_plan_to_route_hints(
    plan: &crate::bus_plan::BusLayerPlan,
    req: &Route3DRequest,
) -> Result<Vec<RouteHint3D>, crate::bus_plan::BusPlanError> {
    let mut hints = Vec::new();
    let u_shift = frame_origin_u_shift(plan);
    let trace_inflate_nm = (req.track_width_nm + 1) / 2 + req.clearance_nm;
    let pad_guard = trace_inflate_nm + req.grid_nm.max(1);
    let via_rad = plan.frame.via_diameter_nm.max(req.grid_nm * 3);

    // Precompute all endpoint pad exclusion boxes (E7)
    let mut pad_exclusions: Vec<BoundsNm> = Vec::with_capacity(req.connections.len() * 2);
    for c in &req.connections {
        pad_exclusions.push(inflate_box(c.from_bounds, pad_guard));
        pad_exclusions.push(inflate_box(c.to_bounds, pad_guard));
    }

    // Crossing footprint bands (E7: never drop share keepout across a crossing point)
    let cross_half = plan.frame.same_lane_via_gap_nm / 2;

    for lane in &plan.lanes {
        let matched = req
            .connections
            .iter()
            .find(|c| c.id == lane.lane_id || c.net == lane.net);
        let conn_id = matched.map_or_else(|| lane.lane_id.clone(), |c| c.id.clone());
        let net_name = matched.map_or_else(|| lane.net.clone(), |c| c.net.clone());

        for run in &lane.runs {
            // Re-map allowed_layer_mask into req.layers bit positions if possible
            let layer_bit = req
                .layers
                .iter()
                .position(|&l| l == run.layer)
                .map_or(0u64, |z| if z < 64 { 1u64 << z } else { 0 });

            hints.push(RouteHint3D::PlanCorridor {
                connection_id: conn_id.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
                hard: false,
                penalty: 40,
            });
            hints.push(RouteHint3D::Corridor {
                net: net_name.clone(),
                layer: run.layer,
                bounds: run.corridor_bounds,
            });
            if layer_bit != 0 {
                hints.push(RouteHint3D::LayerMask {
                    connection_id: conn_id.clone(),
                    u_lo_nm: run.u_lo_nm.saturating_add(u_shift),
                    u_hi_nm: run.u_hi_nm.saturating_add(u_shift),
                    allowed_mask: layer_bit,
                    wrong_layer_penalty: 60,
                });
            }

            // Emit single-layer lane-share keepout ONLY when completely clear of all pad escape boxes & crossings (E7)
            if run.layer != 0 && run.layer != 12 {
                let near_crossing = plan.crossings.iter().any(|cr| {
                    let lo = cr.u_nm.saturating_sub(cross_half);
                    let hi = cr.u_nm.saturating_add(cross_half);
                    run.u_lo_nm <= hi && run.u_hi_nm >= lo
                });
                let touches_pad = pad_exclusions.iter().any(|&pb| boxes_overlap(run.corridor_bounds, pb));
                if !near_crossing && !touches_pad {
                    hints.push(RouteHint3D::Keepout {
                        layer: run.layer,
                        bounds: run.corridor_bounds,
                        allow_net: net_name.clone(),
                    });
                }
            }
        }

        for &vi in &lane.via_indices {
            if let Some(va) = plan.vias.get(vi) {
                hints.push(RouteHint3D::ViaCorridor {
                    connection_id: conn_id.clone(),
                    ordinal: va.ordinal,
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                    from_layer: va.from_layer,
                    to_layer: va.to_layer,
                    radius_nm: via_rad,
                    hard: false,
                });
                hints.push(RouteHint3D::PreferVia {
                    net: net_name.clone(),
                    x_nm: va.x_nm,
                    y_nm: va.y_nm,
                });
            }
        }
    }

    Ok(hints)
}
