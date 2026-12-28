use crate::{BoundsNm, PointNm};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Left = 0,
    Right = 1,
    Bottom = 2,
    Top = 3,
}

#[derive(Debug, Clone)]
pub struct ExitPin {
    pub x_nm: i64,
    pub y_nm: i64,
    pub side: Side,
}

#[derive(Debug, Clone)]
pub struct RelaxedPart {
    pub id: String,
    pub net: String,
    pub bounds: BoundsNm,
    pub cx_nm: i64,
    pub cy_nm: i64,
    pub pin: PointNm,
    pub other_pin: Option<PointNm>,
    pub target: PointNm,
    pub can_turn: bool,
    /// Legacy flag for MLCC caps with minor silkscreen offset — like `pose.ts` `canTurnCap`,
    /// these capacitors are legally rotatable by 90/180/270 degrees.
    pub can_turn_180: bool,
    pub is_cap: bool,
    /// Higher priority claims inner ring closer to target pad (e.g. small HF cap = 20, resistor = 10, bulk cap = -10).
    pub priority: i32,
}

#[derive(Debug, Clone)]
pub struct RelaxedRequest {
    pub usable: BoundsNm,
    pub anchor: BoundsNm,
    pub obstacles: Vec<BoundsNm>,
    pub exit_pins: Vec<ExitPin>,
    pub parts: Vec<RelaxedPart>,
    /// Optional symmetric/differential part pairs (indices or ids resolved via `pairs`).
    pub pairs: Vec<(String, String)>,
    /// Optional RC/LC power-filter daisy chains ordered from IC-nearest cap -> bulk caps -> outer feed resistor.
    pub chains: Vec<Vec<String>>,
    /// Hard minimum clearance (nm), e.g. 300_000 (0.3 mm).
    pub gap_nm: i64,
    /// Soft preferred routing channel gap between parts (nm), e.g. 550_000 (0.55 mm).
    pub comfort_gap_nm: i64,
    /// Soft fanout buffer around anchor edges (nm), e.g. 500_000 (0.50 mm, or 300_000 if assembly clearance exists).
    pub corridor_buffer_nm: i64,
    pub grid_nm: i64,
    pub max_reach_nm: i64,
    pub iterations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaxedMove {
    pub id: String,
    pub dx_nm: i64,
    pub dy_nm: i64,
    /// Rotation delta in degrees: 0, 90, 180, or 270 (CCW).
    pub turn: i32,
}

#[derive(Debug, Clone)]
pub struct RelaxedResult {
    pub moves: Vec<RelaxedMove>,
    pub crossings: usize,
    pub blocked_exits: usize,
    pub crowded_pairs: usize,
    pub total_wire_nm: i64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct PlacedState {
    pub(super) dx_nm: i64,
    pub(super) dy_nm: i64,
    pub(super) turn: i32,
    pub(super) bounds: BoundsNm,
    pub(super) pin: PointNm,
    pub(super) other_pin: Option<PointNm>,
    pub(super) side: Side,
    pub(super) ring: u8,
    pub(super) canonical_turn: bool,
    pub(super) placed: bool,
}

#[derive(Debug, Clone)]
pub(super) struct ChainInfo {
    pub(super) members: Vec<usize>,
    pub(super) side: Side,
    pub(super) wing_dir: i64,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct MemberChainPos {
    pub(super) chain_idx: usize,
    pub(super) pos: usize,
    pub(super) len: usize,
    pub(super) prev_member: Option<usize>,
    pub(super) is_feed_tip: bool,
    pub(super) wing_dir: i64,
}
