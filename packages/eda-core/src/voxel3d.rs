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
//! Seven bytes per voxel plus two on layers with pad/body preferences.

use crate::{BoundsNm, PointNm};

pub const NET_MASK: u16 = 0x0FFF;
pub const MAX_NET_ID: u16 = 4095;
pub const FLAG_SOLID: u16 = 0x1000;
pub const FLAG_PAD: u16 = 0x2000;
pub const FLAG_TRACE: u16 = 0x4000;
pub const FLAG_VIA: u16 = 0x8000;

// Separate from occupancy. Bits 0..11 hold the exempt net (zero for
// overlapping foreign halos), 12..14 the cost and 15 the body flag.
const BODY: u16 = 0x8000;
const BUFFER_NM: i64 = 250_000;

// Anisotropic low-impedance track-hugging & sliver-avoidance flags (1 byte/cell, lazily allocated).
// - `1×pitch` flanking an orthogonal trunk gets HUG (0 extra impedance, overrides sliver).
// - `1.5×pitch .. 3×pitch` wasted sliver band gets SLIVER (+2 impedance), encouraging parallel
//   packing without adding ANY heuristic slack across open board areas!
const HUG_STATIC_H: u8 = 0x01;
const HUG_STATIC_V: u8 = 0x02;
const HUG_DYN_H: u8 = 0x04;
const HUG_DYN_V: u8 = 0x08;
const SLIVER_STATIC_H: u8 = 0x10;
const SLIVER_STATIC_V: u8 = 0x20;
const SLIVER_DYN_H: u8 = 0x40;
const SLIVER_DYN_V: u8 = 0x80;

/// Cap each horizontal dimension to keep memory bounded while preserving <= 4 mil (101.6 um)
/// precision on full 100 mm boards and full 2 mil (50.8 um) precision up to 60 mm windows.
pub const MAX_GRID_DIM: usize = 1200;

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
    /// 2D XY mask (`width * height`) forbidding through-hole vias on/overlapping any physical pad (Via-in-Pad ban).
    pub via_forbidden: Vec<u8>,
    preferences: Vec<Vec<u16>>,
    /// Per-layer low-impedance parallel track-hugging grooves (`1×pitch` flanking horizontal/vertical trunks).
    hug_lanes: Vec<Vec<u8>>,
    /// Lazily allocated per-layer packed soft-keepout slots (up to 3 concurrent `(net_id:12, penalty:8)` entries per cell).
    /// Used for unrouted pad escape aprons & short pending ratline corridors without hard-blocking A*.
    soft_keepouts: Vec<Vec<u64>>,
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
            preferences: vec![Vec::new(); layers.len()],
            hug_lanes: vec![Vec::new(); layers.len()],
            soft_keepouts: vec![Vec::new(); layers.len()],
            layers,
            base_cells: vec![0u16; total],
            dyn_cells: vec![0u16; total],
            congestion: vec![0u8; total],
            present_occ: vec![0u16; total],
            via_forbidden: vec![0u8; width * height],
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
            + self.via_forbidden.len() * std::mem::size_of::<u8>()
            + self.preferences.iter().map(|v| v.len() * 2).sum::<usize>()
            + self.hug_lanes.iter().map(|v| v.len()).sum::<usize>()
            + self.soft_keepouts.iter().map(|v| v.len() * 8).sum::<usize>()
    }

    /// Preferred orthogonal waveguide axis for signal layer `z` on multi-layer boards:
    /// `Some(true)` = Horizontal preferred (even layers: Top, Inner2, ...),
    /// `Some(false)` = Vertical preferred (odd layers: Bottom on 2L / Inner1 / Bottom on 4L, ...),
    /// `None` = single-layer board (isotropic H/V).
    #[inline]
    pub fn preferred_axis_for_layer(&self, z: usize) -> Option<bool> {
        if self.layers.len() <= 1 {
            None
        } else {
            Some(z % 2 == 0)
        }
    }

    /// Paint low-impedance parallel track-hugging grooves flanking an orthogonal trace at `±lane_offset_nm`.
    /// Later traces naturally pack side-by-side at `1×pitch`, preserving unbroken rectangular via fields.
    pub fn paint_hugging_groove_segment(
        &mut self,
        z: usize,
        a: PointNm,
        b: PointNm,
        lane_offset_nm: i64,
        band_half_nm: i64,
        is_dynamic: bool,
    ) {
        if z >= self.layers.len() || lane_offset_nm <= 0 {
            return;
        }
        let is_horiz = a.y_nm == b.y_nm && (b.x_nm - a.x_nm).abs() >= 350_000;
        let is_vert = a.x_nm == b.x_nm && (b.y_nm - a.y_nm).abs() >= 350_000;
        if !is_horiz && !is_vert {
            return;
        }
        let hug_flag = match (is_horiz, is_dynamic) {
            (true, false) => HUG_STATIC_H,
            (false, false) => HUG_STATIC_V,
            (true, true) => HUG_DYN_H,
            (false, true) => HUG_DYN_V,
        };
        let sliver_flag = match (is_horiz, is_dynamic) {
            (true, false) => SLIVER_STATIC_H,
            (false, false) => SLIVER_STATIC_V,
            (true, true) => SLIVER_DYN_H,
            (false, true) => SLIVER_DYN_V,
        };
        let layer = &mut self.hug_lanes[z];
        if layer.is_empty() {
            layer.resize(self.width * self.height, 0);
        }
        let half = band_half_nm.max(self.grid_nm / 2);
        let sliver_lo = lane_offset_nm + half + self.grid_nm;
        let sliver_hi = lane_offset_nm + lane_offset_nm + half;
        let mut paint_band = |min_x: i64, max_x: i64, min_y: i64, max_y: i64, flag: u8| {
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
            for gy in gy0..=gy1 {
                let row = gy * self.width;
                for gx in gx0..=gx1 {
                    layer[row + gx] |= flag;
                }
            }
        };
        if is_horiz {
            let min_x = a.x_nm.min(b.x_nm);
            let max_x = a.x_nm.max(b.x_nm);
            paint_band(min_x, max_x, a.y_nm + lane_offset_nm - half, a.y_nm + lane_offset_nm + half, hug_flag);
            paint_band(min_x, max_x, a.y_nm - lane_offset_nm - half, a.y_nm - lane_offset_nm + half, hug_flag);
            paint_band(min_x, max_x, a.y_nm + sliver_lo, a.y_nm + sliver_hi, sliver_flag);
            paint_band(min_x, max_x, a.y_nm - sliver_hi, a.y_nm - sliver_lo, sliver_flag);
        } else {
            let min_y = a.y_nm.min(b.y_nm);
            let max_y = a.y_nm.max(b.y_nm);
            paint_band(a.x_nm + lane_offset_nm - half, a.x_nm + lane_offset_nm + half, min_y, max_y, hug_flag);
            paint_band(a.x_nm - lane_offset_nm - half, a.x_nm - lane_offset_nm + half, min_y, max_y, hug_flag);
            paint_band(a.x_nm + sliver_lo, a.x_nm + sliver_hi, min_y, max_y, sliver_flag);
            paint_band(a.x_nm - sliver_hi, a.x_nm - sliver_lo, min_y, max_y, sliver_flag);
        }
    }

    /// Zero-slack sliver penalty (`+2`) when running parallel in the wasted `1.5×..2.5×pitch` gap
    /// outside an existing trace (returns `0` inside a `1×pitch` hugging groove OR in open board space).
    #[inline]
    pub fn parallel_sliver_penalty(&self, z: usize, x: usize, y: usize, horizontal: bool) -> u32 {
        let layer = match self.hug_lanes.get(z) {
            Some(l) if !l.is_empty() => l,
            _ => return 0,
        };
        let cell = layer[y * self.width + x];
        let (hug_mask, sliver_mask) = if horizontal {
            (HUG_STATIC_H | HUG_DYN_H, SLIVER_STATIC_H | SLIVER_DYN_H)
        } else {
            (HUG_STATIC_V | HUG_DYN_V, SLIVER_STATIC_V | SLIVER_DYN_V)
        };
        if (cell & hug_mask) != 0 {
            0
        } else if (cell & sliver_mask) != 0 {
            2
        } else {
            0
        }
    }

    /// Forbid placing any through-hole via whose outer copper radius (`via_radius_nm`)
    /// would overlap `bounds` (physical pad copper), regardless of net (strict Via-in-Pad ban).
    pub fn mark_via_forbidden_rect(&mut self, bounds: BoundsNm, via_radius_nm: i64) {
        let rad = via_radius_nm.max(0);
        let (x0, y0) = self.world_to_cell_clamped(bounds.min_x_nm - rad, bounds.min_y_nm - rad);
        let (x1, y1) = self.world_to_cell_clamped(bounds.max_x_nm + rad, bounds.max_y_nm + rad);
        let rad_sq = i128::from(rad) * i128::from(rad);
        for gy in y0..=y1 {
            let py = self.origin_y_nm + (gy as i64) * self.grid_nm;
            let dy = (bounds.min_y_nm - py).max(py - bounds.max_y_nm).max(0) as i128;
            let row = gy * self.width;
            for gx in x0..=x1 {
                let px = self.origin_x_nm + (gx as i64) * self.grid_nm;
                let dx = (bounds.min_x_nm - px).max(px - bounds.max_x_nm).max(0) as i128;
                if dx * dx + dy * dy <= rad_sq {
                    self.via_forbidden[row + gx] = 1;
                }
            }
        }
    }

    /// A pad's soft margin starts at the existing hard clearance. A body
    /// covers only the region between a component's pads, on its own layer.
    pub fn paint_preference(&mut self, z: usize, b: BoundsNm, pad: Option<(u16, i64)>) {
        let radius = pad.map_or(0, |(_, inflate)| inflate + BUFFER_NM);
        let (x0, y0) = self.world_to_cell_clamped(b.min_x_nm - radius, b.min_y_nm - radius);
        let (x1, y1) = self.world_to_cell_clamped(b.max_x_nm + radius, b.max_y_nm + radius);
        let layer = &mut self.preferences[z];
        if layer.is_empty() {
            layer.resize(self.width * self.height, 0);
        }
        for gy in y0..=y1 {
            let y = self.origin_y_nm + gy as i64 * self.grid_nm;
            let dy = (b.min_y_nm - y).max(y - b.max_y_nm).max(0);
            for gx in x0..=x1 {
                let x = self.origin_x_nm + gx as i64 * self.grid_nm;
                let dx = (b.min_x_nm - x).max(x - b.max_x_nm).max(0);
                let cell = &mut layer[gy * self.width + gx];
                if let Some((net, inflate)) = pad {
                    let distance = dx.max(dy);
                    if distance <= inflate || distance >= radius {
                        continue;
                    }
                    let strength = (1 + (radius - distance) * 6 / BUFFER_NM) as u16;
                    let old = (*cell & !BODY) >> 12;
                    let owner = if old == 0 || (*cell & NET_MASK) == net { net } else { 0 };
                    *cell = (*cell & BODY) | (old.max(strength) << 12) | owner;
                } else if dx == 0 && dy == 0 {
                    *cell |= BODY;
                }
            }
        }
    }

    #[inline]
    pub fn preference_cost(&self, z: usize, x: usize, y: usize, net: u16, diagonal: bool) -> u32 {
        let layer = &self.preferences[z];
        if layer.is_empty() {
            return 0;
        }
        let cell = layer[y * self.width + x];
        let pad = if cell & NET_MASK == net { 0 } else { (cell & !BODY) >> 12 };
        let body = if cell & BODY == 0 { 0 } else if diagonal { 9 } else { 2 };
        u32::from(pad) + body
    }

    /// Paint a soft-penalty keepout rectangle on layer `z` exempting `allow_net` (`0` = penalize all nets).
    /// Up to 3 distinct exempt nets coexist per voxel inside one `u64` (3 × 20-bit `(net:12, pen:8)` slots).
    pub fn paint_soft_keepout(&mut self, z: usize, bounds: BoundsNm, allow_net: u16, penalty: u8) {
        if z >= self.layers.len() || penalty == 0 {
            return;
        }
        let x0 = (bounds.min_x_nm - self.origin_x_nm).div_euclid(self.grid_nm);
        let x1 = (bounds.max_x_nm - self.origin_x_nm + self.grid_nm - 1).div_euclid(self.grid_nm);
        let y0 = (bounds.min_y_nm - self.origin_y_nm).div_euclid(self.grid_nm);
        let y1 = (bounds.max_y_nm - self.origin_y_nm + self.grid_nm - 1).div_euclid(self.grid_nm);
        if x1 < 0 || y1 < 0 || x0 >= self.width as i64 || y0 >= self.height as i64 {
            return;
        }
        let gx0 = x0.max(0) as usize;
        let gx1 = x1.min((self.width - 1) as i64) as usize;
        let gy0 = y0.max(0) as usize;
        let gy1 = y1.min((self.height - 1) as i64) as usize;
        let layer = &mut self.soft_keepouts[z];
        if layer.is_empty() {
            layer.resize(self.width * self.height, 0u64);
        }
        let clean_net = u64::from(allow_net & NET_MASK);
        let pen_u64 = u64::from(penalty);
        for gy in gy0..=gy1 {
            let row = gy * self.width;
            for gx in gx0..=gx1 {
                let cell = &mut layer[row + gx];
                let mut v = *cell;
                let mut placed = false;
                let mut min_slot = 0usize;
                let mut min_pen = u64::MAX;
                for slot in 0..3 {
                    let shift = slot * 20;
                    let slot_val = (v >> shift) & 0xF_FFFF;
                    let s_net = slot_val & 0xFFF;
                    let s_pen = (slot_val >> 12) & 0xFF;
                    if s_pen == 0 {
                        let enc = clean_net | (pen_u64 << 12);
                        v = (v & !(0xF_FFFFu64 << shift)) | (enc << shift);
                        placed = true;
                        break;
                    }
                    if s_net == clean_net {
                        if pen_u64 > s_pen {
                            let enc = clean_net | (pen_u64 << 12);
                            v = (v & !(0xF_FFFFu64 << shift)) | (enc << shift);
                        }
                        placed = true;
                        break;
                    }
                    if s_pen < min_pen {
                        min_pen = s_pen;
                        min_slot = slot;
                    }
                }
                if !placed && pen_u64 > min_pen {
                    let shift = min_slot * 20;
                    let enc = clean_net | (pen_u64 << 12);
                    v = (v & !(0xF_FFFFu64 << shift)) | (enc << shift);
                }
                *cell = v;
            }
        }
    }

    /// O(1) lookup of maximum active soft-keepout penalty at `(z, x, y)` for `net_id`.
    #[inline]
    pub fn soft_keepout_cost(&self, z: usize, x: usize, y: usize, net_id: u16) -> u32 {
        let layer = &self.soft_keepouts[z];
        if layer.is_empty() {
            return 0;
        }
        let v = layer[y * self.width + x];
        if v == 0 {
            return 0;
        }
        let qnet = u64::from(net_id & NET_MASK);
        let mut best = 0u64;
        for slot in 0..3 {
            let slot_val = (v >> (slot * 20)) & 0xF_FFFF;
            let s_pen = (slot_val >> 12) & 0xFF;
            if s_pen > best {
                let s_net = slot_val & 0xFFF;
                if s_net == 0 || s_net != qnet {
                    best = s_pen;
                }
            }
        }
        best as u32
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

        // A pad halo is already inflated by the trace radius and clearance.
        // Test grid *centres* against it: rounding both edges out by another
        // cell can close the only legal column between fine-pitch neighbours.
        // A* checks both orthogonal neighbours before stepping diagonally.
        let (lower, upper) = if flags & FLAG_PAD != 0 {
            (self.grid_nm - 1, 0)
        } else {
            (0, self.grid_nm - 1)
        };
        let x0 = (min_x - self.origin_x_nm + lower).div_euclid(self.grid_nm);
        let x1 = (max_x - self.origin_x_nm + upper).div_euclid(self.grid_nm);
        let y0 = (min_y - self.origin_y_nm + lower).div_euclid(self.grid_nm);
        let y1 = (max_y - self.origin_y_nm + upper).div_euclid(self.grid_nm);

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

        let r_sq = (radius_nm.max(0) as u128) * (radius_nm.max(0) as u128);
        let clean_net = net_id & NET_MASK;

        for gy in gy0..=gy1 {
            let py = self.origin_y_nm + (gy as i64) * self.grid_nm;
            let row = (z * self.height + gy) * self.width;
            for gx in gx0..=gx1 {
                let px = self.origin_x_nm + (gx as i64) * self.grid_nm;
                if !point_segment_within_dist_sq_closed(px, py, a.x_nm, a.y_nm, b.x_nm, b.y_nm, r_sq) {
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
            if dyn_owner != clean_net || self.present_occ[idx] > 1 {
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
        // Strict Via-in-Pad ban: never drill/place a via overlapping any SMD or PTH pad (even same-net!).
        if self.via_forbidden[gy * self.width + gx] != 0 {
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
                        if dyn_owner != clean_net || self.present_occ[idx] > 1 {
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
        for layer in &mut self.hug_lanes {
            for c in layer.iter_mut() {
                *c &= HUG_STATIC_H | HUG_STATIC_V | SLIVER_STATIC_H | SLIVER_STATIC_V;
            }
        }
    }

    /// Stamp a routed trace voxel + its materialized clearance halo into `dyn_cells`.
    pub fn mark_dynamic_disk(
        &mut self,
        z: usize,
        gx: usize,
        gy: usize,
        spacing_nm: i64,
        flags: u16,
        net_id: u16,
        touched: &mut Vec<usize>,
    ) {
        // Compare in metric units, not against a rounded-up radius in cells.
        // Legal parallel tracks can be only a fraction of a cell above the limit.
        let r = (spacing_nm / self.grid_nm) as isize;
        let step_sq = i128::from(self.grid_nm).pow(2);
        let spacing_sq = i128::from(spacing_nm).pow(2);
        let clean_net = net_id & NET_MASK;
        for dy in -r..=r {
            let cy = gy as isize + dy;
            if cy < 0 || cy >= self.height as isize {
                continue;
            }
            for dx in -r..=r {
                if ((dx * dx + dy * dy) as i128) * step_sq >= spacing_sq {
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
    /// Kept for legacy compatibility; `router3d` now drives congestion from exact 2x-nm
    /// conflict witnesses via [`Self::bump_congestion_disk`] to eliminate halo false positives.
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

    /// Bump historical congestion in an exact metric disk around `(z, gx, gy)`.
    /// Used by exact 2x-nm witness PathFinder so legal parallel track halos never incur false penalties.
    pub fn bump_congestion_disk(
        &mut self,
        z: usize,
        gx: usize,
        gy: usize,
        radius_nm: i64,
        delta: u8,
    ) {
        if z >= self.layers.len() || delta == 0 {
            return;
        }
        let r = ((radius_nm.max(self.grid_nm)) / self.grid_nm) as isize;
        let step_sq = i128::from(self.grid_nm).pow(2);
        let rad_sq = i128::from(radius_nm.max(self.grid_nm)).pow(2);
        for dy in -r..=r {
            let cy = gy as isize + dy;
            if cy < 0 || cy >= self.height as isize {
                continue;
            }
            for dx in -r..=r {
                if ((dx * dx + dy * dy) as i128) * step_sq > rad_sq {
                    continue;
                }
                let cx = gx as isize + dx;
                if cx < 0 || cx >= self.width as isize {
                    continue;
                }
                let idx = self.idx(z, cx as usize, cy as usize);
                self.congestion[idx] = self.congestion[idx].saturating_add(delta);
            }
        }
    }

    /// Decay historical congestion by `rho_num8 / 8` (e.g. `7/8` under `ScheduleTier::Migrating`).
    pub fn decay_congestion(&mut self, rho_num8: u8) {
        if rho_num8 >= 8 {
            return;
        }
        let mul = rho_num8 as u16;
        for h in &mut self.congestion {
            if *h > 0 {
                *h = ((*h as u16 * mul) >> 3) as u8;
            }
        }
    }

    /// Project the fine 2-mil 3D voxel grid into a compact multi-layer coarse semantic
    /// ASCII matrix (default 0.50 mm/cell, row 0 = visual top / maxY, col 0 = left / minX)
    /// designed specifically for LLM spatial reasoning and discrete grid planning.
    ///
    /// Wire net visualization:
    /// - Auto-generated nets starting with `$` (`$2N45`, `$2N30`, ...) get concise digits `'1'..='9'`.
    /// - Real named nets (`ADC_Q+`, `ADC_Q-`, `L0_SCL`, `A3V3`, ...) get intuitive single-char
    ///   markers (`+`, `-`, `~`, `*`, `%`, ...) paired with their exact real names in `trace_legend`.
    pub fn export_coarse_map(
        &self,
        requested_cell_nm: i64,
        parts: &[CoarsePartBox],
        unresolved_segments: &[(PointNm, PointNm)],
        via_clear_cells: usize,
        net_names: &[String],
    ) -> CoarseVoxelMap {
        let max_coarse_dim = 44i64;
        let fine_span_x = (self.width as i64) * self.grid_nm;
        let fine_span_y = (self.height as i64) * self.grid_nm;
        let base_step = requested_cell_nm.max(self.grid_nm);
        let fine_per_coarse = ((base_step + self.grid_nm / 2) / self.grid_nm).max(1);
        let min_step_for_cap =
            ((fine_span_x.max(fine_span_y) + max_coarse_dim * self.grid_nm - 1) / (max_coarse_dim * self.grid_nm))
                .max(1);
        let stride = fine_per_coarse.max(min_step_for_cap) as usize;
        let cell_nm = (stride as i64) * self.grid_nm;

        let cols = ((self.width + stride - 1) / stride).max(1);
        let rows = ((self.height + stride - 1) / stride).max(1);
        let top_y_nm = self.origin_y_nm + (rows as i64) * cell_nm;

        let world_to_col = |x_nm: i64| -> usize {
            ((x_nm - self.origin_x_nm).div_euclid(cell_nm)).clamp(0, (cols - 1) as i64) as usize
        };
        let world_to_row = |y_nm: i64| -> usize {
            let from_bottom =
                ((y_nm - self.origin_y_nm).div_euclid(cell_nm)).clamp(0, (rows - 1) as i64) as usize;
            rows - 1 - from_bottom
        };

        // Precompute legend entries (bounding col/row span per labeled part)
        let mut legend: Vec<CoarseLegendEntry> = Vec::with_capacity(parts.len());
        for p in parts {
            let c0 = world_to_col(p.bounds.min_x_nm);
            let c1 = world_to_col(p.bounds.max_x_nm);
            let r0 = world_to_row(p.bounds.max_y_nm);
            let r1 = world_to_row(p.bounds.min_y_nm);
            legend.push(CoarseLegendEntry {
                symbol: p.symbol,
                ref_name: p.ref_name.clone(),
                layer: p.layer,
                col0: c0.min(c1),
                row0: r0.min(r1),
                col1: c0.max(c1),
                row1: r0.max(r1),
            });
        }

        // Precompute unresolved segment markers on coarse grid
        let mut alert_cells = vec![false; rows * cols];
        for &(a, b) in unresolved_segments {
            let steps = 24i64;
            for s in 0..=steps {
                let x = a.x_nm + ((b.x_nm - a.x_nm) * s) / steps;
                let y = a.y_nm + ((b.y_nm - a.y_nm) * s) / steps;
                let c = world_to_col(x);
                let r = world_to_row(y);
                alert_cells[r * cols + c] = true;
            }
        }

        // Precompute all-layer via-ready cells (sampled at coarse cell center)
        let mut via_ready = vec![false; rows * cols];
        let mut via_pockets: Vec<CoarseViaPocket> = Vec::new();
        if self.layers.len() > 1 {
            for r in 0..rows {
                let fy_from_bottom = rows - 1 - r;
                let gy = (fy_from_bottom * stride + stride / 2).min(self.height - 1);
                for c in 0..cols {
                    let gx = (c * stride + stride / 2).min(self.width - 1);
                    if self.can_place_via(gx, gy, via_clear_cells, 0, false).is_some() {
                        via_ready[r * cols + c] = true;
                    }
                }
            }
            // Collect well-spaced via pockets (stride 3 coarse cells) closest to grid center
            let mid_c = (cols / 2) as isize;
            let mid_r = (rows / 2) as isize;
            let mut candidates: Vec<(isize, usize, usize, i64, i64)> = Vec::new();
            for r in (1..rows.saturating_sub(1)).step_by(2) {
                for c in (1..cols.saturating_sub(1)).step_by(2) {
                    if !via_ready[r * cols + c] {
                        continue;
                    }
                    let fy_from_bottom = rows - 1 - r;
                    let gx = (c * stride + stride / 2).min(self.width - 1);
                    let gy = (fy_from_bottom * stride + stride / 2).min(self.height - 1);
                    let pt = self.cell_to_world(gx, gy);
                    let d = (c as isize - mid_c).abs() + (r as isize - mid_r).abs();
                    candidates.push((d, c, r, pt.x_nm, pt.y_nm));
                }
            }
            candidates.sort_by_key(|x| x.0);
            for (_, col, row, x_nm, y_nm) in candidates.into_iter().take(12) {
                via_pockets.push(CoarseViaPocket { col, row, x_nm, y_nm });
            }
        }

        // Collect every net_id that actually has trace copper (`FLAG_TRACE`) on base or dyn grids,
        // and assign each net a collision-free character symbol:
        // - `$...` auto nets -> '1'..'9'
        // - real named nets -> '+' / '-' for differential +/-, else '~','*','%','&',':',';','^','/','\\'
        let max_nid = net_names.len();
        let mut net_has_dyn = vec![false; max_nid];
        let mut net_has_base = vec![false; max_nid];
        let mut net_layer_mask = vec![0u32; max_nid];
        for z in 0..self.layers.len() {
            let z_bit = 1u32 << (z.min(31));
            let layer_start = z * self.height * self.width;
            let layer_end = layer_start + self.height * self.width;
            for idx in layer_start..layer_end {
                let d = self.dyn_cells[idx];
                if (d & FLAG_TRACE) != 0 {
                    let nid = (d & NET_MASK) as usize;
                    if nid > 0 && nid < max_nid {
                        net_has_dyn[nid] = true;
                        net_layer_mask[nid] |= z_bit;
                    }
                }
                let b = self.base_cells[idx];
                if (b & FLAG_TRACE) != 0 {
                    let nid = (b & NET_MASK) as usize;
                    if nid > 0 && nid < max_nid {
                        net_has_base[nid] = true;
                        net_layer_mask[nid] |= z_bit;
                    }
                }
            }
        }

        let mut active_trace_nids: Vec<usize> = (1..max_nid)
            .filter(|&nid| net_has_dyn[nid] || net_has_base[nid])
            .collect();
        // Deterministic ordering: newly routed (`dyn`) first, then named nets before `$` auto nets, then alphabetical
        active_trace_nids.sort_by(|&a, &b| {
            net_has_dyn[b]
                .cmp(&net_has_dyn[a])
                .then_with(|| net_names[a].starts_with('$').cmp(&net_names[b].starts_with('$')))
                .then_with(|| net_names[a].cmp(&net_names[b]))
        });

        let mut net_symbol = vec!['='; max_nid];
        let mut used_named_syms: Vec<char> = Vec::new();
        let named_pool: [char; 11] = ['~', '*', '%', '&', ':', ';', '^', '/', '\\', '+', '-'];
        let mut next_digit: u8 = b'1';
        let mut trace_legend: Vec<CoarseTraceLegendEntry> = Vec::with_capacity(active_trace_nids.len());

        for &nid in &active_trace_nids {
            let name = &net_names[nid];
            let sym = if name.starts_with('$') {
                if next_digit <= b'9' {
                    let ch = next_digit as char;
                    next_digit += 1;
                    ch
                } else {
                    '='
                }
            } else {
                let lower = name.to_ascii_lowercase();
                let preferred = if name.ends_with('+') || lower.ends_with("_p") || lower.ends_with("dp") {
                    Some('+')
                } else if name.ends_with('-') || lower.ends_with("_n") || lower.ends_with("dn") {
                    Some('-')
                } else {
                    None
                };
                if let Some(p) = preferred.filter(|ch| !used_named_syms.contains(ch)) {
                    used_named_syms.push(p);
                    p
                } else if let Some(&free) = named_pool.iter().find(|ch| !used_named_syms.contains(ch)) {
                    used_named_syms.push(free);
                    free
                } else {
                    '='
                }
            };
            net_symbol[nid] = sym;
            let mut layer_ids = Vec::new();
            for (z, &lid) in self.layers.iter().enumerate() {
                if (net_layer_mask[nid] & (1u32 << z.min(31))) != 0 {
                    layer_ids.push(lid);
                }
            }
            trace_legend.push(CoarseTraceLegendEntry {
                symbol: sym,
                net: name.clone(),
                source: if net_has_dyn[nid] {
                    "proposed".to_string()
                } else {
                    "existing".to_string()
                },
                layers: layer_ids,
            });
        }

        let mut layer_grids: Vec<(i32, Vec<String>)> = Vec::with_capacity(self.layers.len());
        for (z, &layer_id) in self.layers.iter().enumerate() {
            let mut grid_rows = Vec::with_capacity(rows);
            for r in 0..rows {
                let mut line = String::with_capacity(cols);
                let fy_from_bottom = rows - 1 - r;
                let gy0 = (fy_from_bottom * stride).min(self.height - 1);
                let gy1 = ((fy_from_bottom + 1) * stride - 1).min(self.height - 1);
                for c in 0..cols {
                    let gx0 = (c * stride).min(self.width - 1);
                    let gx1 = ((c + 1) * stride - 1).min(self.width - 1);

                    // 1. Check labeled part occupancy on this layer (anchor '@' takes priority)
                    let mut part_sym: Option<char> = None;
                    for leg in &legend {
                        if leg.layer == layer_id && c >= leg.col0 && c <= leg.col1 && r >= leg.row0 && r <= leg.row1 {
                            if leg.symbol == '@' {
                                part_sym = Some('@');
                                break;
                            }
                            if part_sym.is_none() {
                                part_sym = Some(leg.symbol);
                            }
                        }
                    }

                    // 2. Scan fine 2-mil voxels inside this coarse cell (tracking dominant trace net_id)
                    let mut has_via = false;
                    let mut has_trace = false;
                    let mut dyn_trace_nid: usize = 0;
                    let mut base_trace_nid: usize = 0;
                    let mut has_solid = false;
                    let mut has_free = false;
                    for gy in gy0..=gy1 {
                        let row_off = (z * self.height + gy) * self.width;
                        for gx in gx0..=gx1 {
                            let idx = row_off + gx;
                            let b = self.base_cells[idx];
                            let d = self.dyn_cells[idx];
                            if ((b | d) & FLAG_VIA) != 0 {
                                has_via = true;
                            }
                            if (d & FLAG_TRACE) != 0 {
                                has_trace = true;
                                let nid = (d & NET_MASK) as usize;
                                if nid > 0 && dyn_trace_nid == 0 {
                                    dyn_trace_nid = nid;
                                }
                            }
                            if (b & FLAG_TRACE) != 0 {
                                has_trace = true;
                                let nid = (b & NET_MASK) as usize;
                                if nid > 0 && base_trace_nid == 0 {
                                    base_trace_nid = nid;
                                }
                            }
                            if (b & FLAG_SOLID) != 0 {
                                has_solid = true;
                            }
                            if b == 0 && d == 0 {
                                has_free = true;
                            }
                        }
                    }

                    let trace_nid = if dyn_trace_nid != 0 { dyn_trace_nid } else { base_trace_nid };
                    let trace_ch = if trace_nid > 0 && trace_nid < net_symbol.len() {
                        net_symbol[trace_nid]
                    } else {
                        '='
                    };

                    let ch = if has_via {
                        'o'
                    } else if let Some(sym) = part_sym {
                        sym
                    } else if has_trace {
                        trace_ch
                    } else if alert_cells[r * cols + c] && z == 0 {
                        '!'
                    } else if has_solid && !has_free {
                        '#'
                    } else if via_ready[r * cols + c] {
                        'v'
                    } else if has_solid {
                        '#'
                    } else {
                        '.'
                    };
                    line.push(ch);
                }
                grid_rows.push(line);
            }
            layer_grids.push((layer_id, grid_rows));
        }

        CoarseVoxelMap {
            origin_x_nm: self.origin_x_nm,
            origin_y_nm: self.origin_y_nm,
            top_y_nm,
            cell_nm,
            cols,
            rows,
            legend,
            trace_legend,
            via_pockets,
            layer_grids,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CoarseTraceLegendEntry {
    pub symbol: char,
    pub net: String,
    pub source: String,
    pub layers: Vec<i32>,
}

#[derive(Debug, Clone)]
pub struct CoarsePartBox {
    pub symbol: char,
    pub ref_name: String,
    pub layer: i32,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct CoarseLegendEntry {
    pub symbol: char,
    pub ref_name: String,
    pub layer: i32,
    pub col0: usize,
    pub row0: usize,
    pub col1: usize,
    pub row1: usize,
}

#[derive(Debug, Clone)]
pub struct CoarseViaPocket {
    pub col: usize,
    pub row: usize,
    pub x_nm: i64,
    pub y_nm: i64,
}

#[derive(Debug, Clone)]
pub struct CoarseVoxelMap {
    pub origin_x_nm: i64,
    pub origin_y_nm: i64,
    pub top_y_nm: i64,
    pub cell_nm: i64,
    pub cols: usize,
    pub rows: usize,
    pub legend: Vec<CoarseLegendEntry>,
    pub trace_legend: Vec<CoarseTraceLegendEntry>,
    pub via_pockets: Vec<CoarseViaPocket>,
    pub layer_grids: Vec<(i32, Vec<String>)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellStatus {
    Free { congestion: u8 },
    SoftConflict { congestion: u8, occ: u16 },
    Blocked,
}

/// Exact 256-bit unsigned product `(hi, lo)` of two `u128` values using only safe standard Rust.
#[inline]
fn mul_u128_wide(a: u128, b: u128) -> (u128, u128) {
    let a_lo = a & 0xFFFF_FFFF_FFFF_FFFF;
    let a_hi = a >> 64;
    let b_lo = b & 0xFFFF_FFFF_FFFF_FFFF;
    let b_hi = b >> 64;

    let ll = a_lo * b_lo;
    let lh = a_lo * b_hi;
    let hl = a_hi * b_lo;
    let hh = a_hi * b_hi;

    let mid1 = (ll >> 64) + (lh & 0xFFFF_FFFF_FFFF_FFFF) + (hl & 0xFFFF_FFFF_FFFF_FFFF);
    let lo = (ll & 0xFFFF_FFFF_FFFF_FFFF) | ((mid1 & 0xFFFF_FFFF_FFFF_FFFF) << 64);
    let hi = hh + (lh >> 64) + (hl >> 64) + (mid1 >> 64);
    (hi, lo)
}

/// Exact division-free, overflow-safe closed distance check: `dist(P, seg(A, B))^2 <= r_sq`.
/// Fixes both `floor(K^2 / s) <= r^2` false inclusion (e.g., `A=(0,0), B=(2,1), P=(1,2), r=1`)
/// and `K^2` `i128` overflow on huge coordinates (Wave-4 Stream 3 Shewchuk audit).
#[inline]
pub(crate) fn point_segment_within_dist_sq_closed(
    px: i64,
    py: i64,
    ax: i64,
    ay: i64,
    bx: i64,
    by: i64,
    r_sq: u128,
) -> bool {
    let abx = i128::from(bx) - i128::from(ax);
    let aby = i128::from(by) - i128::from(ay);
    let apx = i128::from(px) - i128::from(ax);
    let apy = i128::from(py) - i128::from(ay);
    let ab_len_sq = abx.unsigned_abs() * abx.unsigned_abs() + aby.unsigned_abs() * aby.unsigned_abs();
    if ab_len_sq == 0 {
        let d_sq = apx.unsigned_abs() * apx.unsigned_abs() + apy.unsigned_abs() * apy.unsigned_abs();
        return d_sq <= r_sq;
    }
    let dot = apx * abx + apy * aby;
    if dot <= 0 {
        let d_sq = apx.unsigned_abs() * apx.unsigned_abs() + apy.unsigned_abs() * apy.unsigned_abs();
        return d_sq <= r_sq;
    }
    if dot >= 0 && (dot as u128) >= ab_len_sq {
        let bpx = i128::from(px) - i128::from(bx);
        let bpy = i128::from(py) - i128::from(by);
        let d_sq = bpx.unsigned_abs() * bpx.unsigned_abs() + bpy.unsigned_abs() * bpy.unsigned_abs();
        return d_sq <= r_sq;
    }
    // Exact division-free test: |ap × ab|^2 <= r_sq * |ab|^2 in 256-bit unsigned arithmetic.
    let cross_abs = (apx * aby - apy * abx).unsigned_abs();
    mul_u128_wide(cross_abs, cross_abs) <= mul_u128_wide(r_sq, ab_len_sq)
}

/// Exact division-free, overflow-safe strict distance check: `dist(P, seg(A, B))^2 < r_sq`.
#[inline]
pub(crate) fn point_segment_strictly_within_dist_sq(
    px: i64,
    py: i64,
    ax: i64,
    ay: i64,
    bx: i64,
    by: i64,
    r_sq: u128,
) -> bool {
    let abx = i128::from(bx) - i128::from(ax);
    let aby = i128::from(by) - i128::from(ay);
    let apx = i128::from(px) - i128::from(ax);
    let apy = i128::from(py) - i128::from(ay);
    let ab_len_sq = abx.unsigned_abs() * abx.unsigned_abs() + aby.unsigned_abs() * aby.unsigned_abs();
    if ab_len_sq == 0 {
        let d_sq = apx.unsigned_abs() * apx.unsigned_abs() + apy.unsigned_abs() * apy.unsigned_abs();
        return d_sq < r_sq;
    }
    let dot = apx * abx + apy * aby;
    if dot <= 0 {
        let d_sq = apx.unsigned_abs() * apx.unsigned_abs() + apy.unsigned_abs() * apy.unsigned_abs();
        return d_sq < r_sq;
    }
    if dot >= 0 && (dot as u128) >= ab_len_sq {
        let bpx = i128::from(px) - i128::from(bx);
        let bpy = i128::from(py) - i128::from(by);
        let d_sq = bpx.unsigned_abs() * bpx.unsigned_abs() + bpy.unsigned_abs() * bpy.unsigned_abs();
        return d_sq < r_sq;
    }
    let cross_abs = (apx * aby - apy * abx).unsigned_abs();
    mul_u128_wide(cross_abs, cross_abs) < mul_u128_wide(r_sq, ab_len_sq)
}

#[cfg(test)]
mod exact_dist_tests {
    use super::*;

    #[test]
    fn exact_closed_segment_distance_avoids_floor_false_positive_and_u256_overflow() {
        // Wave-4 S3 counterexample 1: A=(0,0), B=(2,1), P=(1,2), r=1 => true d^2 = 9/5 = 1.8 > 1
        assert!(!point_segment_within_dist_sq_closed(1, 2, 0, 0, 2, 1, 1));
        assert!(point_segment_within_dist_sq_closed(1, 2, 0, 0, 2, 1, 2));
        // Exact boundary equality: A=(0,0), B=(3,4), P=(0,5) => |cross|=15, |ab|=5 => d=3 (d^2=9)
        assert!(point_segment_within_dist_sq_closed(0, 5, 0, 0, 3, 4, 9));
        assert!(!point_segment_within_dist_sq_closed(0, 5, 0, 0, 3, 4, 8));

        // Wave-4 S3 counterexample 2: huge 2^34 coords where |cross|^2 = 2^134 overflows i128!
        let b = 1i64 << 34;
        let p = 1i64 << 33;
        // Distance from (p, 0) to diagonal (0,0)-(b,b) is p / sqrt(2), so d^2 = p^2 / 2 = 2^65
        let exact_d_sq = 1u128 << 65;
        assert!(point_segment_within_dist_sq_closed(p, 0, 0, 0, b, b, exact_d_sq));
        assert!(!point_segment_within_dist_sq_closed(p, 0, 0, 0, b, b, exact_d_sq - 1));
    }
}
