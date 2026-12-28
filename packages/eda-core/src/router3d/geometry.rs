use super::types::{MaterializedTrack, MaterializedVia, RouteConnection};
use crate::voxel3d::VoxelGrid3D;
use crate::{BoundsNm, PointNm};
use std::collections::{HashMap, HashSet};

/// Convert a 3D voxel cell path into simplified octilinear copper tracks + vias,
/// adding clean metric escape stubs to exact pad centers.
#[derive(Clone, Debug)]
pub(super) struct RoutedCellPath {
    pub(super) cells: Vec<(usize, usize, usize)>,
    /// True when `cells[0]` tapped onto an already-routed same-net trunk (NOT `conn.from_pt`).
    pub(super) start_is_trunk: bool,
    /// True when `cells.last()` tapped onto an already-routed same-net trunk (NOT `conn.to_pt`).
    pub(super) end_is_trunk: bool,
}

fn point_strictly_on_segment(pt: PointNm, a: PointNm, b: PointNm) -> bool {
    if pt == a || pt == b {
        return false;
    }
    let min_x = a.x_nm.min(b.x_nm);
    let max_x = a.x_nm.max(b.x_nm);
    let min_y = a.y_nm.min(b.y_nm);
    let max_y = a.y_nm.max(b.y_nm);
    if pt.x_nm < min_x || pt.x_nm > max_x || pt.y_nm < min_y || pt.y_nm > max_y {
        return false;
    }
    let dx1 = (pt.x_nm - a.x_nm) as i128;
    let dy1 = (pt.y_nm - a.y_nm) as i128;
    let dx2 = (b.x_nm - a.x_nm) as i128;
    let dy2 = (b.y_nm - a.y_nm) as i128;
    dx1 * dy2 == dy1 * dx2
}

/// Split parent tracks at any interior Steiner T-junction vertex so `smooth::polish`
/// can pin the exact T-junction coordinate and preserve 0 nm electrical continuity.
pub(super) fn split_tracks_at_junctions(
    tracks: &mut Vec<MaterializedTrack>,
    net_ids: &HashMap<String, u16>,
    pinned_junctions: &HashSet<(u16, i32, PointNm)>,
) {
    if pinned_junctions.is_empty() {
        return;
    }
    let mut by_net_layer: HashMap<(u16, i32), Vec<PointNm>> = HashMap::new();
    for &(nid, layer, pt) in pinned_junctions {
        by_net_layer.entry((nid, layer)).or_default().push(pt);
    }
    let mut out = Vec::with_capacity(tracks.len() + pinned_junctions.len());
    for tr in tracks.drain(..) {
        let Some(&nid) = net_ids.get(&tr.net) else {
            out.push(tr);
            continue;
        };
        let Some(pts) = by_net_layer.get(&(nid, tr.layer)) else {
            out.push(tr);
            continue;
        };
        let mut splits: Vec<PointNm> = pts
            .iter()
            .copied()
            .filter(|&pt| point_strictly_on_segment(pt, tr.a, tr.b))
            .collect();
        if splits.is_empty() {
            out.push(tr);
            continue;
        }
        splits.sort_by_key(|p| (p.x_nm - tr.a.x_nm).abs() + (p.y_nm - tr.a.y_nm).abs());
        splits.dedup();
        let mut cur = tr.a;
        for pt in splits {
            out.push(MaterializedTrack {
                conn_id: tr.conn_id.clone(),
                net: tr.net.clone(),
                layer: tr.layer,
                width_nm: tr.width_nm,
                a: cur,
                b: pt,
            });
            cur = pt;
        }
        out.push(MaterializedTrack {
            conn_id: tr.conn_id,
            net: tr.net,
            layer: tr.layer,
            width_nm: tr.width_nm,
            a: cur,
            b: tr.b,
        });
    }
    *tracks = out;
}

pub(super) fn extract_geometry(
    grid: &VoxelGrid3D,
    conn: &RouteConnection,
    routed: &RoutedCellPath,
    track_width_nm: i64,
    base_track_width_nm: i64,
    via_hole_nm: i64,
    via_diameter_nm: i64,
    tracks_out: &mut Vec<MaterializedTrack>,
    vias_out: &mut Vec<MaterializedVia>,
) {
    let cells = &routed.cells;
    if cells.is_empty() {
        return;
    }

    let pad_stub_width = |bounds: BoundsNm| -> i64 {
        let min_dim = (bounds.max_x_nm - bounds.min_x_nm)
            .abs()
            .min((bounds.max_y_nm - bounds.min_y_nm).abs());
        if track_width_nm > base_track_width_nm && min_dim > 0 && min_dim < track_width_nm {
            min_dim.max(base_track_width_nm).min(track_width_nm)
        } else {
            track_width_nm
        }
    };
    let (from_px, from_py) = grid.world_to_cell_clamped(conn.from_pt.x_nm, conn.from_pt.y_nm);
    let (to_px, to_py) = grid.world_to_cell_clamped(conn.to_pt.x_nm, conn.to_pt.y_nm);
    let from_escaped = !routed.start_is_trunk
        && cells
            .first()
            .map_or(false, |&(_, gx, gy)| gx != from_px || gy != from_py);
    let to_escaped = !routed.end_is_trunk
        && cells
            .last()
            .map_or(false, |&(_, gx, gy)| gx != to_px || gy != to_py);
    let start_stub_w = if from_escaped && track_width_nm > base_track_width_nm {
        base_track_width_nm
    } else {
        pad_stub_width(conn.from_bounds)
    };
    let end_stub_w = if to_escaped && track_width_nm > base_track_width_nm {
        base_track_width_nm
    } else {
        pad_stub_width(conn.to_bounds)
    };

    // Group consecutive cells on the same layer into planar polylines, emitting vias at layer switches.
    let mut seg_start = 0usize;
    for i in 1..=cells.len() {
        let layer_switch = i < cells.len() && cells[i].0 != cells[i - 1].0;
        let at_end = i == cells.len();
        if !layer_switch && !at_end {
            continue;
        }
        let z = cells[seg_start].0;
        let layer_id = grid.layers[z];
        let mut pts: Vec<PointNm> = Vec::new();
        for &(cz, gx, gy) in &cells[seg_start..i] {
            debug_assert_eq!(cz, z);
            let w = grid.cell_to_world(gx, gy);
            if pts.last() != Some(&w) {
                pts.push(w);
            }
        }
        let first_cell_pt = pts[0];
        let last_cell_pt = *pts.last().unwrap();
        let separate_start_stub =
            seg_start == 0 && !routed.start_is_trunk && start_stub_w < track_width_nm && conn.from_pt != first_cell_pt;
        let separate_end_stub =
            at_end && !routed.end_is_trunk && end_stub_w < track_width_nm && conn.to_pt != last_cell_pt;

        if seg_start == 0 && !routed.start_is_trunk && !separate_start_stub && pts[0] != conn.from_pt {
            pts.insert(0, conn.from_pt);
        }
        if at_end && !routed.end_is_trunk && !separate_end_stub && pts.last() != Some(&conn.to_pt) {
            pts.push(conn.to_pt);
        }

        if separate_start_stub {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                start_stub_w,
                conn.from_pt,
                first_cell_pt,
                tracks_out,
            );
        }

        // Simplify collinear vertices while preserving exact octilinear geometry
        let simplified = simplify_collinear(&pts);
        for w in simplified.windows(2) {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                track_width_nm,
                w[0],
                w[1],
                tracks_out,
            );
        }

        if separate_end_stub {
            emit_octilinear_segments(
                &conn.id,
                &conn.net,
                layer_id,
                end_stub_w,
                last_cell_pt,
                conn.to_pt,
                tracks_out,
            );
        }

        if layer_switch {
            let from_layer = grid.layers[cells[i - 1].0];
            let to_layer = grid.layers[cells[i].0];
            let via_pt = grid.cell_to_world(cells[i - 1].1, cells[i - 1].2);
            vias_out.push(MaterializedVia {
                conn_id: conn.id.clone(),
                net: conn.net.clone(),
                x_nm: via_pt.x_nm,
                y_nm: via_pt.y_nm,
                hole_nm: via_hole_nm,
                diameter_nm: via_diameter_nm,
                from_layer,
                to_layer,
            });
            seg_start = i;
        }
    }
}

pub(super) fn simplify_collinear(pts: &[PointNm]) -> Vec<PointNm> {
    if pts.len() <= 2 {
        return pts.to_vec();
    }
    let mut out = vec![pts[0]];
    for i in 1..pts.len() - 1 {
        let a = *out.last().unwrap();
        let b = pts[i];
        let c = pts[i + 1];
        let dx1 = (b.x_nm - a.x_nm) as i128;
        let dy1 = (b.y_nm - a.y_nm) as i128;
        let dx2 = (c.x_nm - b.x_nm) as i128;
        let dy2 = (c.y_nm - b.y_nm) as i128;
        let collinear = dx1 * dy2 == dy1 * dx2 && (dx1 * dx2 + dy1 * dy2) >= 0;
        if !collinear {
            out.push(b);
        }
    }
    if out.last() != pts.last() {
        out.push(*pts.last().unwrap());
    }
    out
}

/// Emit 1 octilinear segment if `(a, b)` is already horizontal/vertical/45°,
/// or split an off-grid metric escape stub into a 45° + axis-aligned dogleg so
/// EasyEDA Pro `isValidOctilinearStroke` passes 100% while preserving exact pad centers.
fn emit_octilinear_segments(
    conn_id: &str,
    net: &str,
    layer: i32,
    width_nm: i64,
    a: PointNm,
    b: PointNm,
    out: &mut Vec<MaterializedTrack>,
) {
    let dx = b.x_nm - a.x_nm;
    let dy = b.y_nm - a.y_nm;
    if dx == 0 && dy == 0 {
        return;
    }
    let adx = dx.abs();
    let ady = dy.abs();
    if adx == 0 || ady == 0 || adx == ady {
        out.push(MaterializedTrack {
            conn_id: conn_id.to_string(),
            net: net.to_string(),
            layer,
            width_nm,
            a,
            b,
        });
        return;
    }
    let diag = adx.min(ady);
    let mid = PointNm {
        x_nm: a.x_nm + dx.signum() * diag,
        y_nm: a.y_nm + dy.signum() * diag,
    };
    out.push(MaterializedTrack {
        conn_id: conn_id.to_string(),
        net: net.to_string(),
        layer,
        width_nm,
        a,
        b: mid,
    });
    out.push(MaterializedTrack {
        conn_id: conn_id.to_string(),
        net: net.to_string(),
        layer,
        width_nm,
        a: mid,
        b,
    });
}

