#![forbid(unsafe_code)]

//! Local 3D Voxel Grid (`X × Y × Layer`) for PCB materialized collision & multi-layer routing.
//!
//! Each voxel occupies 2 bytes (`u16`):
//! - bits  0..12 (`NET_MASK`): interned net ID (`0` = unowned/free, `1..=4095` = net)
//! - bit  12 (`FLAG_SOLID`): permanent non-routable obstacle / board edge / foreign keepout
//! - bit  13 (`FLAG_PAD`): component pad copper (same net allowed to connect)
//! - bit  14 (`FLAG_TRACE`): existing or routed trace copper
//! - bit  15 (`FLAG_VIA`): through-hole via footprint across all layers
//!
//! Plus a flat `Vec<u8>` historical congestion map and `Vec<u16>` current-pass occupancy
//! counter for PathFinder negotiated-congestion rip-up & reroute.
//!
//! Memory footprint for a typical `30 mm × 30 mm × 4 layers` window at 2 mil (`50_800 nm`):
//! `600 × 600 × 4 = 1.44M` voxels → `~2.88 MB` (`cells`) + `~1.44 MB` (`congestion`).

use crate::{BoundsNm, PointNm};

pub const NET_MASK: u16 = 0x0FFF;
pub const MAX_NET_ID: u16 = 4095;
pub const FLAG_SOLID: u16 = 0x1000;
pub const FLAG_PAD: u16 = 0x2000;
pub const FLAG_TRACE: u16 = 0x4000;
pub const FLAG_VIA: u16 = 0x8000;

/// Cap each horizontal dimension to keep memory strictly bounded even on huge boards.
/// `800 × 800` at 2 mil covers `40.64 mm × 40.64 mm`.
pub const MAX_GRID_DIM: usize = 800;

#[derive(Debug, Clone)]
pub struct VoxelGrid3D {
    pub origin_x_nm: i64,
    pub origin_y_nm: i64,
    pub grid_nm: i64,
    pub width: usize,
    pub height: usize,
    /// EasyEDA Pro signal layer IDs corresponding to `z = 0..layers.len()` (e.g. `[1, 2]` or `[1, 15, 16, 2]`).
    pub layers: Vec<i32>,
    /// Static/permanent layer cells (board edge, existing copper/vias, pads).
    pub base_cells: Vec<u16>,
    /// Dynamic routed trace/via layer cells updated during PathFinder passes.
    pub dyn_cells: Vec<u16>,
    /// Historical congestion penalty accumulated across negotiated-congestion passes.
    pub congestion: Vec<u8>,
    /// Number of routed nets currently occupying each voxel in the active pass.
    pub present_occ: Vec<u16>,
}

impl VoxelGrid3D {
    pub fn new(window: BoundsNm, requested_grid_nm: i64, layers: Vec<i32>) -> Result<Self, String> {
        if requested_grid_nm <= 0 {
            return Err("grid_nm must be positive".to_string());
        }
        if layers.is_empty() || layers.len() > 16 {
            return Err("layers must contain 1..=16 signal layers".to_string());
        }
        if window.min_x_nm >= window.max_x_nm || window.min_y_nm >= window.max_y_nm {
            return Err("invalid 3D voxel window".to_string());
        }

        let span_x = window.max_x_nm - window.min_x_nm;
        let span_y = window.max_y_nm - window.min_y_nm;
        // Choose integer multiple of requested_grid_nm if window exceeds MAX_GRID_DIM.
        let max_span = span_x.max(span_y);
        let max_cells_i64 = (MAX_GRID_DIM as i64) - 2;
        let scale = ((max_span + (max_cells_i64 * requested_grid_nm) - 1)
            / (max_cells_i64 * requested_grid_nm))
            .max(1);
        let grid_nm = requested_grid_nm * scale;

        let origin_x_nm = window.min_x_nm.div_euclid(grid_nm) * grid_nm;
        let origin_y_nm = window.min_y_nm.div_euclid(grid_nm) * grid_nm;
        let width = (((window.max_x_nm - origin_x_nm + grid_nm - 1) / grid_nm) + 1)
            .clamp(4, MAX_GRID_DIM as i64) as usize;
        let height = (((window.max_y_nm - origin_y_nm + grid_nm - 1) / grid_nm) + 1)
            .clamp(4, MAX_GRID_DIM as i64) as usize;

        let total = layers.len() * width * height;
        Ok(Self {
            origin_x_nm,
            origin_y_nm,
            grid_nm,
            width,
            height,
            layers,
            base_cells: vec![0u16; total],
            dyn_cells: vec![0u16; total],
            congestion: vec![0u8; total],
            present_occ: vec![0u16; total],
        })
    }

    #[inline]
    pub fn layer_count(&self) -> usize {
        self.layers.len()
    }

    #[inline]
    pub fn layer_index(&self, layer_id: i32) -> Option<usize> {
        self.layers.iter().position(|&l| l == layer_id)
    }

    #[inline]
    pub fn idx(&self, z: usize, gx: usize, gy: usize) -> usize {
        (z * self.height + gy) * self.width + gx
    }

    #[inline]
    pub fn cell_to_world(&self, gx: usize, gy: usize) -> PointNm {
        PointNm {
            x_nm: self.origin_x_nm + (gx as i64) * self.grid_nm,
            y_nm: self.origin_y_nm + (gy as i64) * self.grid_nm,
        }
    }

    #[inline]
    pub fn world_to_cell_clamped(&self, x_nm: i64, y_nm: i64) -> (usize, usize) {
        let gx = ((x_nm - self.origin_x_nm + self.grid_nm / 2).div_euclid(self.grid_nm))
            .clamp(0, (self.width - 1) as i64) as usize;
        let gy = ((y_nm - self.origin_y_nm + self.grid_nm / 2).div_euclid(self.grid_nm))
            .clamp(0, (self.height - 1) as i64) as usize;
        (gx, gy)
    }

    /// Total heap bytes used by the core voxel + congestion buffers.
    pub fn memory_bytes(&self) -> usize {
        self.base_cells.len() * std::mem::size_of::<u16>()
            + self.dyn_cells.len() * std::mem::size_of::<u16>()
            + self.congestion.len() * std::mem::size_of::<u8>()
            + self.present_occ.len() * std::mem::size_of::<u16>()
    }

    /// Rasterize an axis-aligned rectangle into `base_cells` on a specific signal layer.
    pub fn rasterize_base_rect(
        &mut self,
        z: usize,
        bounds: BoundsNm,
        inflate_nm: i64,
        flags: u16,
        net_id: u16,
    ) {
        if z >= self.layers.len() {
            return;
        }
        let min_x = bounds.min_x_nm - inflate_nm;
        let max_x = bounds.max_x_nm + inflate_nm;
        let min_y = bounds.min_y_nm - inflate_nm;
        let max_y = bounds.max_y_nm + inflate_nm;

        let x0 = (min_x - self.origin_x_nm).div_euclid(self.grid_nm);
        let x1 = (max_x - self.origin_x_nm + self.grid_nm - 1).div_euclid(self.grid_nm);
        let y0 = (min_y - self.origin_y_nm).div_euclid(self.grid_nm);
        let y1 = (max_y - self.origin_y_nm + self.grid_nm - 1).div_euclid(self.grid_nm);

        if x1 < 0 || y1 < 0 || x0 >= self.width as i64 || y0 >= self.height as i64 {
            return;
        }
        let gx0 = x0.max(0) as usize;
        let gx1 = x1.min((self.width - 1) as i64) as usize;
        let gy0 = y0.max(0) as usize;
        let gy1 = y1.min((self.height - 1) as i64) as usize;

        let clean_net = net_id & NET_MASK;
        for gy in gy0..=gy1 {
            let row = (z * self.height + gy) * self.width;
            for gx in gx0..=gx1 {
                let idx = row + gx;
                let existing = self.base_cells[idx];
                let existing_net = existing & NET_MASK;
                let next_flags = (existing & !NET_MASK) | (flags & !NET_MASK);
                // If two distinct nets overlap in the inflated clearance halo, mark SOLID
                // so neither net can route illegally through the shared exclusion seam.
                if existing_net != 0 && clean_net != 0 && existing_net != clean_net {
                    self.base_cells[idx] = FLAG_SOLID;
                } else if (existing & FLAG_SOLID) != 0 && existing_net == 0 {
                    self.base_cells[idx] = FLAG_SOLID;
                } else {
                    let chosen_net = if clean_net != 0 { clean_net } else { existing_net };
                    self.base_cells[idx] = next_flags | chosen_net;
                }
            }
        }
    }

    /// Rasterize a rectangle across ALL signal layers (e.g. through-hole pad / via / board keepout).
    pub fn rasterize_base_rect_all_layers(
        &mut self,
        bounds: BoundsNm,
        inflate_nm: i64,
        flags: u16,
        net_id: u16,
    ) {
        for z in 0..self.layers.len() {
            self.rasterize_base_rect(z, bounds, inflate_nm, flags, net_id);
        }
    }

    /// Rasterize a capsule/segment into `base_cells` (for existing board copper lines).
    pub fn rasterize_base_segment(
        &mut self,
        z: usize,
        a: PointNm,
        b: PointNm,
        radius_nm: i64,
        flags: u16,
        net_id: u16,
    ) {
        if z >= self.layers.len() {
            return;
        }
        let min_x = a.x_nm.min(b.x_nm) - radius_nm;
        let max_x = a.x_nm.max(b.x_nm) + radius_nm;
        let min_y = a.y_nm.min(b.y_nm) - radius_nm;
        let max_y = a.y_nm.max(b.y_nm) + radius_nm;

        let x0 = (min_x - self.origin_x_nm).div_euclid(self.grid_nm);
        let x1 = (max_x - self.origin_x_nm + self.grid_nm - 1).div_euclid(self.grid_nm);
        let y0 = (min_y - self.origin_y_nm).div_euclid(self.grid_nm);
        let y1 = (max_y - self.origin_y_nm + self.grid_nm - 1).div_euclid(self.grid_nm);
        if x1 < 0 || y1 < 0 || x0 >= self.width as i64 || y0 >= self.height as i64 {
            return;
        }

        let gx0 = x0.max(0) as usize;
        let gx1 = x1.min((self.width - 1) as i64) as usize;
        let gy0 = y0.max(0) as usize;
        let gy1 = y1.min((self.height - 1) as i64) as usize;

        let r_sq = (radius_nm as i128) * (radius_nm as i128);
        let clean_net = net_id & NET_MASK;

        for gy in gy0..=gy1 {
            let py = self.origin_y_nm + (gy as i64) * self.grid_nm;
            let row = (z * self.height + gy) * self.width;
            for gx in gx0..=gx1 {
                let px = self.origin_x_nm + (gx as i64) * self.grid_nm;
                if point_segment_dist_sq(px, py, a.x_nm, a.y_nm, b.x_nm, b.y_nm) > r_sq {
                    continue;
                }
                let idx = row + gx;
                let existing = self.base_cells[idx];
                let existing_net = existing & NET_MASK;
                let next_flags = (existing & !NET_MASK) | (flags & !NET_MASK);
                if existing_net != 0 && clean_net != 0 && existing_net != clean_net {
                    self.base_cells[idx] = FLAG_SOLID;
                } else if (existing & FLAG_SOLID) != 0 && existing_net == 0 {
                    self.base_cells[idx] = FLAG_SOLID;
                } else {
                    let chosen_net = if clean_net != 0 { clean_net } else { existing_net };
                    self.base_cells[idx] = next_flags | chosen_net;
                }
            }
        }
    }

    /// Block all cells strictly outside the usable board bounds (with edge clearance).
    pub fn block_outside_usable(&mut self, usable: BoundsNm) {
        for gy in 0..self.height {
            let py = self.origin_y_nm + (gy as i64) * self.grid_nm;
            let y_out = py < usable.min_y_nm || py > usable.max_y_nm;
            for gx in 0..self.width {
                let px = self.origin_x_nm + (gx as i64) * self.grid_nm;
                if y_out || px < usable.min_x_nm || px > usable.max_x_nm {
                    for z in 0..self.layers.len() {
                        let idx = self.idx(z, gx, gy);
                        self.base_cells[idx] = FLAG_SOLID;
                    }
                }
            }
        }
    }

    /// Check if `net_id` is allowed to enter `(z, gx, gy)` against static `base_cells`.
    #[inline]
    pub fn is_base_free_for_net(&self, z: usize, gx: usize, gy: usize, net_id: u16) -> bool {
        let cell = self.base_cells[self.idx(z, gx, gy)];
        if cell == 0 {
            return true;
        }
        let owner = cell & NET_MASK;
        if (cell & FLAG_SOLID) != 0 && owner == 0 {
            return false;
        }
        owner == (net_id & NET_MASK) && (cell & FLAG_SOLID) == 0
    }

    /// Check if `net_id` can traverse `(z, gx, gy)` considering both static obstacles and
    /// dynamically routed tracks. When `allow_soft_conflict` is true, foreign dynamic traces
    /// are traversable (at extra PathFinder cost) while static obstacles remain hard-blocked.
    #[inline]
    pub fn trace_cell_status(
        &self,
        z: usize,
        gx: usize,
        gy: usize,
        net_id: u16,
        allow_soft_conflict: bool,
    ) -> CellStatus {
        let idx = self.idx(z, gx, gy);
        let base = self.base_cells[idx];
        let clean_net = net_id & NET_MASK;
        if base != 0 {
            let owner = base & NET_MASK;
            if (base & FLAG_SOLID) != 0 || owner != clean_net {
                return CellStatus::Blocked;
            }
        }
        let dyn_val = self.dyn_cells[idx];
        if dyn_val != 0 {
            let dyn_owner = dyn_val & NET_MASK;
            if dyn_owner != 0 && dyn_owner != clean_net {
                return if allow_soft_conflict {
                    CellStatus::SoftConflict {
                        congestion: self.congestion[idx],
                        occ: self.present_occ[idx],
                    }
                } else {
                    CellStatus::Blocked
                };
            }
        }
        CellStatus::Free {
            congestion: self.congestion[idx],
        }
    }

    /// Check if a through-hole via for `net_id` can legally be placed at `(gx, gy)` across ALL layers
    /// with circular clearance radius `radius_cells` (covers `via_diameter/2 + clearance`).
    pub fn can_place_via(
        &self,
        gx: usize,
        gy: usize,
        radius_cells: usize,
        net_id: u16,
        allow_soft_conflict: bool,
    ) -> Option<u32> {
        let r = radius_cells as isize;
        let r_sq = r * r;
        if gx < radius_cells
            || gy < radius_cells
            || gx + radius_cells >= self.width
            || gy + radius_cells >= self.height
        {
            return None;
        }
        let clean_net = net_id & NET_MASK;
        let mut soft_penalty: u32 = 0;

        for dy in -r..=r {
            for dx in -r..=r {
                if dx * dx + dy * dy > r_sq {
                    continue;
                }
                let cx = (gx as isize + dx) as usize;
                let cy = (gy as isize + dy) as usize;
                for z in 0..self.layers.len() {
                    let idx = self.idx(z, cx, cy);
                    let base = self.base_cells[idx];
                    if base != 0 {
                        let owner = base & NET_MASK;
                        if (base & FLAG_SOLID) != 0 || owner != clean_net {
                            return None;
                        }
                    }
                    let dyn_val = self.dyn_cells[idx];
                    if dyn_val != 0 {
                        let dyn_owner = dyn_val & NET_MASK;
                        if dyn_owner != 0 && dyn_owner != clean_net {
                            if !allow_soft_conflict {
                                return None;
                            }
                            soft_penalty = soft_penalty.saturating_add(1 + self.congestion[idx] as u32);
                        }
                    }
                }
            }
        }
        Some(soft_penalty)
    }

    /// Clear dynamic trace/via buffers before a fresh PathFinder pass.
    pub fn clear_dynamic(&mut self) {
        self.dyn_cells.fill(0);
        self.present_occ.fill(0);
    }

    /// Stamp a routed trace voxel + its materialized clearance halo into `dyn_cells`.
    pub fn mark_dynamic_disk(
        &mut self,
        z: usize,
        gx: usize,
        gy: usize,
        radius_cells: usize,
        flags: u16,
        net_id: u16,
        touched: &mut Vec<usize>,
    ) {
        let r = radius_cells as isize;
        let r_sq = r * r;
        let clean_net = net_id & NET_MASK;
        for dy in -r..=r {
            let cy = gy as isize + dy;
            if cy < 0 || cy >= self.height as isize {
                continue;
            }
            for dx in -r..=r {
                if dx * dx + dy * dy > r_sq {
                    continue;
                }
                let cx = gx as isize + dx;
                if cx < 0 || cx >= self.width as isize {
                    continue;
                }
                let idx = self.idx(z, cx as usize, cy as usize);
                let prev = self.dyn_cells[idx];
                let prev_net = prev & NET_MASK;
                if prev_net == 0 {
                    self.dyn_cells[idx] = (flags & !NET_MASK) | clean_net;
                    self.present_occ[idx] = 1;
                    touched.push(idx);
                } else if prev_net != clean_net {
                    // Conflict between two routed nets on this voxel
                    self.present_occ[idx] = self.present_occ[idx].saturating_add(1);
                    touched.push(idx);
                }
            }
        }
    }

    /// Bump historical congestion on every voxel occupied by > 1 distinct routed net.
    pub fn accumulate_congestion(&mut self) -> usize {
        let mut conflicts = 0usize;
        for i in 0..self.present_occ.len() {
            if self.present_occ[i] > 1 {
                conflicts += 1;
                self.congestion[i] = self.congestion[i].saturating_add(12);
            }
        }
        conflicts
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellStatus {
    Free { congestion: u8 },
    SoftConflict { congestion: u8, occ: u16 },
    Blocked,
}

#[inline]
fn point_segment_dist_sq(px: i64, py: i64, ax: i64, ay: i64, bx: i64, by: i64) -> i128 {
    let abx = (bx - ax) as i128;
    let aby = (by - ay) as i128;
    let apx = (px - ax) as i128;
    let apy = (py - ay) as i128;
    let ab_len_sq = abx * abx + aby * aby;
    if ab_len_sq == 0 {
        return apx * apx + apy * apy;
    }
    let dot = apx * abx + apy * aby;
    if dot <= 0 {
        return apx * apx + apy * apy;
    }
    if dot >= ab_len_sq {
        let bpx = (px - bx) as i128;
        let bpy = (py - by) as i128;
        return bpx * bpx + bpy * bpy;
    }
    // Perpendicular distance squared = |ap × ab|^2 / |ab|^2
    let cross = apx * aby - apy * abx;
    (cross * cross) / ab_len_sq
}
