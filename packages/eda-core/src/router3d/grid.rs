use crate::voxel3d::{CellStatus, VoxelGrid3D};
use crate::PointNm;

pub(super) fn build_disk_offsets(extra_nm: i64, grid_nm: i64) -> Vec<(isize, isize)> {
    if extra_nm <= 0 || grid_nm <= 0 {
        return Vec::new();
    }
    let r_cells = ((extra_nm + grid_nm - 1) / grid_nm) as isize;
    let r_sq = i128::from(extra_nm) * i128::from(extra_nm);
    let g = i128::from(grid_nm);
    let mut out = Vec::new();
    for dy in -r_cells..=r_cells {
        for dx in -r_cells..=r_cells {
            if dx == 0 && dy == 0 {
                continue;
            }
            let dist_sq = ((dx as i128) * g).pow(2) + ((dy as i128) * g).pow(2);
            if dist_sq <= r_sq {
                out.push((dx, dy));
            }
        }
    }
    // Always include 4 cardinal neighbors if extra_nm > 0 so sub-grid extra width is respected conservatively.
    if out.is_empty() {
        out.extend_from_slice(&[(1, 0), (-1, 0), (0, 1), (0, -1)]);
    }
    out
}

#[inline]
pub(super) fn trace_disk_status(
    grid: &VoxelGrid3D,
    z: usize,
    gx: usize,
    gy: usize,
    net_id: u16,
    allow_soft: bool,
    extra_offsets: &[(isize, isize)],
) -> CellStatus {
    let center = grid.trace_cell_status(z, gx, gy, net_id, allow_soft);
    if extra_offsets.is_empty() || matches!(center, CellStatus::Blocked) {
        return center;
    }
    let mut max_cong: u8 = match center {
        CellStatus::Free { congestion } => congestion,
        CellStatus::SoftConflict { congestion, .. } => congestion,
        CellStatus::Blocked => return CellStatus::Blocked,
    };
    let mut max_occ: u16 = match center {
        CellStatus::SoftConflict { occ, .. } => occ,
        _ => 0,
    };
    let w = grid.width as isize;
    let h = grid.height as isize;
    let bx = gx as isize;
    let by = gy as isize;
    for &(ox, oy) in extra_offsets {
        let nx = bx + ox;
        let ny = by + oy;
        if nx < 0 || ny < 0 || nx >= w || ny >= h {
            return CellStatus::Blocked;
        }
        match grid.trace_cell_status(z, nx as usize, ny as usize, net_id, allow_soft) {
            CellStatus::Blocked => return CellStatus::Blocked,
            CellStatus::Free { congestion } => {
                if congestion > max_cong {
                    max_cong = congestion;
                }
            }
            CellStatus::SoftConflict { congestion, occ } => {
                if congestion > max_cong {
                    max_cong = congestion;
                }
                if occ > max_occ {
                    max_occ = occ;
                }
            }
        }
    }
    if max_occ > 0 {
        CellStatus::SoftConflict {
            congestion: max_cong,
            occ: max_occ,
        }
    } else {
        CellStatus::Free {
            congestion: max_cong,
        }
    }
}

fn base_line_clear(
    grid: &VoxelGrid3D,
    z: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    net_id: u16,
    allow_soft: bool,
) -> bool {
    let dx = x1 as isize - x0 as isize;
    let dy = y1 as isize - y0 as isize;
    let steps = dx.abs().max(dy.abs());
    for s in 0..=steps {
        let cx = if steps == 0 {
            x0
        } else {
            (x0 as isize + (dx * s) / steps) as usize
        };
        let cy = if steps == 0 {
            y0
        } else {
            (y0 as isize + (dy * s) / steps) as usize
        };
        if matches!(
            grid.trace_cell_status(z, cx, cy, net_id, allow_soft),
            CellStatus::Blocked
        ) {
            return false;
        }
    }
    true
}

fn base_octilinear_clear(
    grid: &VoxelGrid3D,
    z: usize,
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    net_id: u16,
    allow_soft: bool,
) -> bool {
    let dx = x1 as isize - x0 as isize;
    let dy = y1 as isize - y0 as isize;
    let adx = dx.abs();
    let ady = dy.abs();
    if adx == 0 || ady == 0 || adx == ady {
        return base_line_clear(grid, z, x0, y0, x1, y1, net_id, allow_soft);
    }
    let diag = adx.min(ady);
    let mx = (x0 as isize + dx.signum() * diag) as usize;
    let my = (y0 as isize + dy.signum() * diag) as usize;
    base_line_clear(grid, z, x0, y0, mx, my, net_id, allow_soft)
        && base_line_clear(grid, z, mx, my, x1, y1, net_id, allow_soft)
}

/// Start A* on the pad itself when the full trace width fits there.
/// For wider traces leaving a fine-pitch pad (e.g. 0.5-1.2 mm power trace exiting a 0.35 mm pad),
/// find the nearest full-width-clear escape cell(s) reachable by a clean base-width octilinear neck-down stub.
pub(super) fn find_escape_cells(
    grid: &VoxelGrid3D,
    z: usize,
    pt: PointNm,
    net_id: u16,
    allow_soft: bool,
    extra_offsets: &[(isize, isize)],
) -> Vec<(usize, usize)> {
    let (px, py) = grid.world_to_cell_clamped(pt.x_nm, pt.y_nm);
    if !matches!(
        trace_disk_status(grid, z, px, py, net_id, allow_soft, extra_offsets),
        CellStatus::Blocked
    ) {
        return vec![(px, py)];
    }
    if extra_offsets.is_empty() {
        return Vec::new();
    }
    // Base-width center must be reachable so the short neck-down stub is physically legal.
    if matches!(
        grid.trace_cell_status(z, px, py, net_id, allow_soft),
        CellStatus::Blocked
    ) {
        return Vec::new();
    }
    let extra_r = extra_offsets
        .iter()
        .map(|&(ox, oy)| ox.abs().max(oy.abs()))
        .max()
        .unwrap_or(1);
    let max_r = (extra_r + 16).min(48);
    let w = grid.width as isize;
    let h = grid.height as isize;
    // Keep up to 1 closest escape cell per directional sector (+X, -X, +Y, -Y)
    let mut sector_best: [Option<(usize, usize)>; 4] = [None; 4];
    for r in 1..=max_r {
        for dy in -r..=r {
            for dx in -r..=r {
                if dx.abs().max(dy.abs()) != r {
                    continue;
                }
                let sector = if dx.abs() >= dy.abs() {
                    if dx > 0 { 0 } else { 1 }
                } else if dy > 0 {
                    2
                } else {
                    3
                };
                if sector_best[sector].is_some() {
                    continue;
                }
                let nx = px as isize + dx;
                let ny = py as isize + dy;
                if nx < 0 || ny < 0 || nx >= w || ny >= h {
                    continue;
                }
                let ux = nx as usize;
                let uy = ny as usize;
                if matches!(
                    trace_disk_status(grid, z, ux, uy, net_id, allow_soft, extra_offsets),
                    CellStatus::Blocked
                ) {
                    continue;
                }
                if !base_octilinear_clear(grid, z, px, py, ux, uy, net_id, allow_soft) {
                    continue;
                }
                sector_best[sector] = Some((ux, uy));
            }
        }
        if sector_best.iter().all(|s| s.is_some()) {
            break;
        }
    }
    sector_best.into_iter().flatten().collect()
}
