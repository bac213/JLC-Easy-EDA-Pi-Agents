use crate::pathfinder::{CongestionHeatmapV2, CopperVerificationV1};
use crate::voxel3d::{CoarsePartBox, CoarseVoxelMap};
use crate::{BoundsNm, PointNm};

#[derive(Debug, Clone)]
pub enum RouteHint3D {
    /// Soft underpass cost between a two-terminal component's pads.
    Body { layer: i32, bounds: BoundsNm },
    /// Prefer routing `net` through `bounds` on `layer` (lowers A* planar step cost inside corridor).
    Corridor { net: String, layer: i32, bounds: BoundsNm },
    /// Encourage `net` to place a layer-switching via near `(x_nm, y_nm)` (reduces via penalty nearby).
    PreferVia { net: String, x_nm: i64, y_nm: i64 },
    /// Temporarily block `bounds` on `layer` (`0` = all layers) for all nets except `allow_net`.
    Keepout { layer: i32, bounds: BoundsNm, allow_net: String },
    /// Softly penalize `bounds` on `layer` (`0`/`12` = all layers) for all nets except `allow_net`
    /// (protects unrouted neighboring pad escape mouths & short pending ratline corridors without deadlocking).
    SoftKeepout { layer: i32, bounds: BoundsNm, allow_net: String, penalty: u32 },
    /// V2 planned layer-run corridor bound to `connection_id` (or matching `net`).
    PlanCorridor {
        connection_id: String,
        layer: i32,
        bounds: BoundsNm,
        hard: bool,
        penalty: u32,
    },
    /// V2 allowed layer bitmask (bit `k` -> `req.layers[k]`) over along-route coordinate `[u_lo_nm, u_hi_nm]`.
    LayerMask {
        connection_id: String,
        u_lo_nm: i64,
        u_hi_nm: i64,
        allowed_mask: u64,
        wrong_layer_penalty: u32,
    },
    /// V2 planned via anchor corridor for `(from_layer <-> to_layer)` transitions.
    ViaCorridor {
        connection_id: String,
        ordinal: usize,
        x_nm: i64,
        y_nm: i64,
        from_layer: i32,
        to_layer: i32,
        radius_nm: i64,
        hard: bool,
    },
}

#[derive(Debug, Clone)]
pub struct CoarseMapSpec {
    pub cell_nm: i64,
    pub parts: Vec<CoarsePartBox>,
}

#[derive(Debug, Clone)]
pub struct Obstacle3D {
    /// Copper layer ID (`1`, `2`, `15`..`44`), or `0`/`12` for all layers (e.g. through-hole via / keepout).
    pub layer: i32,
    pub net: String,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct SegmentObstacle3D {
    pub layer: i32,
    pub net: String,
    pub width_nm: i64,
    pub a: PointNm,
    pub b: PointNm,
}

#[derive(Debug, Clone)]
pub struct Pad3D {
    pub id: String,
    pub net: String,
    /// `12` means multi-layer / through-hole pad.
    pub layer: i32,
    pub center: PointNm,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct RouteConnection {
    pub id: String,
    pub net: String,
    pub from_layer: i32,
    pub to_layer: i32,
    pub from_pt: PointNm,
    pub to_pt: PointNm,
    pub from_bounds: BoundsNm,
    pub to_bounds: BoundsNm,
    pub priority: i32,
    /// Optional per-connection copper width override in nm (e.g. 600_000 for 0.6 mm power bus,
    /// 220_000 for 90-ohm impedance trace). `None` falls back to `Route3DRequest::track_width_nm`.
    pub width_nm: Option<i64>,
    /// Optional per-connection clearance override in nm. `None` falls back to `Route3DRequest::clearance_nm`.
    pub clearance_nm: Option<i64>,
    /// Optional per-connection via drill hole diameter in nm. `None` falls back to `Route3DRequest::via_hole_nm`.
    pub via_hole_nm: Option<i64>,
    /// Optional per-connection via outer pad diameter in nm. `None` falls back to `Route3DRequest::via_diameter_nm`.
    pub via_diameter_nm: Option<i64>,
}

impl RouteConnection {
    #[inline]
    pub fn effective_width_nm(&self, default_width_nm: i64) -> i64 {
        self.width_nm.filter(|&w| w > 0).unwrap_or(default_width_nm).max(1)
    }

    #[inline]
    pub fn effective_clearance_nm(&self, default_clearance_nm: i64) -> i64 {
        self.clearance_nm
            .filter(|&c| c >= 0)
            .unwrap_or(default_clearance_nm)
            .max(0)
    }

    #[inline]
    pub fn effective_via_hole_nm(&self, default_via_hole_nm: i64) -> i64 {
        self.via_hole_nm
            .filter(|&h| h > 0)
            .unwrap_or(default_via_hole_nm)
            .max(100_000)
    }

    #[inline]
    pub fn effective_via_diameter_nm(&self, default_via_diameter_nm: i64, effective_hole_nm: i64) -> i64 {
        self.via_diameter_nm
            .filter(|&d| d > 0)
            .unwrap_or(default_via_diameter_nm)
            .max(effective_hole_nm + 100_000)
    }
}

#[derive(Debug, Clone)]
pub struct Route3DRequest {
    pub window: BoundsNm,
    pub usable: BoundsNm,
    pub grid_nm: i64,
    pub layers: Vec<i32>,
    pub track_width_nm: i64,
    pub clearance_nm: i64,
    pub via_hole_nm: i64,
    pub via_diameter_nm: i64,
    pub allow_vias: bool,
    pub obstacles: Vec<Obstacle3D>,
    pub existing_lines: Vec<SegmentObstacle3D>,
    pub pads: Vec<Pad3D>,
    pub connections: Vec<RouteConnection>,
    pub hints: Vec<RouteHint3D>,
    pub map_spec: Option<CoarseMapSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedTrack {
    pub conn_id: String,
    pub net: String,
    pub layer: i32,
    pub width_nm: i64,
    pub a: PointNm,
    pub b: PointNm,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterializedVia {
    pub conn_id: String,
    pub net: String,
    pub x_nm: i64,
    pub y_nm: i64,
    pub hole_nm: i64,
    pub diameter_nm: i64,
    pub from_layer: i32,
    pub to_layer: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnresolvedRoute {
    pub conn_id: String,
    pub net: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct Route3DResult {
    pub tracks: Vec<MaterializedTrack>,
    pub vias: Vec<MaterializedVia>,
    pub unresolved: Vec<UnresolvedRoute>,
    pub memory_bytes: usize,
    pub iterations_used: usize,
    pub coarse_map: Option<CoarseVoxelMap>,
    /// Lossless sparse RLE `congestion/v2` heatmap emitted when PathFinder negotiated
    /// congestion ran (nonzero congestion or unresolved nets), ready for Stage 3/4 feedback.
    pub congestion_v2: Option<CongestionHeatmapV2>,
    /// Independent post-polish 2x-nm spatial-bucket physical clearance verification (V3.1 ROI #1).
    pub verification: CopperVerificationV1,
    /// True when the router gracefully stopped early on an explicit soft wall-clock `time_budget_ms`
    /// while preserving the best conflict-free partial routing state found so far.
    pub budget_stopped: bool,
}

