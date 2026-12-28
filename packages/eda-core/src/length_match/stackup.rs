use super::geometry::isqrt_floor_u128;
use super::types::TuneReject;
use std::collections::BTreeMap;

// ============================================================================
// Deep #1 V2: Pure i128 Femtosecond Cross-Layer Delay Engine, JLCPCB 2/4/6L
// Stackups, Parametric Dinic Max-Flow Collaborative Slot Partitioning & MSDTW
// ============================================================================

/// Default microstrip propagation slowness on FR-4 (er_eff = 3.10 -> 5,873 fs/mm).
pub const DEFAULT_MICROSTRIP_FS_PER_MM: u64 = 5_873;
/// Default stripline propagation slowness on FR-4 (er = 4.20 -> 6,836 fs/mm).
pub const DEFAULT_STRIPLINE_FS_PER_MM: u64 = 6_836;
/// Default plated through-hole via barrel slowness on FR-4 (9,500 fs/mm).
pub const DEFAULT_VIA_BARREL_FS_PER_MM: u64 = 9_500;
/// Default lumped via pad/antipad capacitive delay (0.5 * Z0 * C_via = 6,250 fs).
pub const DEFAULT_VIA_PAD_CAP_FS: u64 = 6_250;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LayerPropagationKind {
    Microstrip,
    Stripline,
    DualStripline,
    CoplanarWaveguide,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LayerTimingEntry {
    pub layer_id: i32,
    pub kind: LayerPropagationKind,
    /// Conservative propagation slowness bounds in femtoseconds per millimetre (`fs/mm`).
    /// For exact calibrated values, set `delay_lo_fs_per_mm == delay_hi_fs_per_mm`.
    pub delay_lo_fs_per_mm: u64,
    pub delay_hi_fs_per_mm: u64,
    /// Physical Z-elevation of this copper layer from board top in nanometres (for via barrel Z-span).
    pub z_elevation_nm: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViaDelayModel {
    /// Plated barrel effective slowness in `fs/mm` (typically 8_500..11_000 fs/mm in FR-4).
    pub barrel_fs_per_mm: u64,
    /// Lumped pad + antipad capacitive delay per via transition in `fs` (e.g. 6_250 fs).
    pub pad_cap_fs: u64,
    /// Optional additional delay per mm of unused through-hole stub (0 if back-drilled/blind).
    pub stub_extra_fs_per_mm: u64,
    /// Hard upper bound on unused stub length before returning `ViaStubExcessive` (0 = disabled).
    pub max_stub_nm: i64,
}

impl Default for ViaDelayModel {
    fn default() -> Self {
        Self {
            barrel_fs_per_mm: DEFAULT_VIA_BARREL_FS_PER_MM,
            pad_cap_fs: DEFAULT_VIA_PAD_CAP_FS,
            stub_extra_fs_per_mm: 0,
            max_stub_nm: 0,
        }
    }
}

/// Built-in JLCPCB (嘉立创) standard 2/4/6-layer FR-4 stackup presets (1.6 mm nominal).
/// Copper layer IDs follow EasyEDA Pro / JLCPCB native numbering:
/// Top = 1, Bottom = 2, Inner1 = 15, Inner2 = 16, Inner3 = 17, Inner4 = 18.
/// All presets support per-layer caller overrides via `with_layer_override` / `with_er_override`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JlcpcbStackupPreset {
    /// 2-layer 1.6 mm FR-4 (Top=1, Bottom=2, microstrip er_eff=3.10 -> 5,873 fs/mm).
    Fr4TwoLayer16mm,
    /// 4-layer 1.6 mm FR-4 JLC04161H-7628 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16 stripline 6,836 fs/mm).
    Fr4FourLayerJlc04161h7628,
    /// 4-layer 1.6 mm FR-4 JLC04161H-3313 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16 stripline 6,836 fs/mm).
    Fr4FourLayerJlc04161h3313,
    /// 6-layer 1.6 mm FR-4 JLC06161H-3313 (outer 1/2 microstrip 5,873 fs/mm; inner 15/16/17/18 stripline 6,836 fs/mm).
    Fr4SixLayerJlc06161h3313,
}

#[derive(Debug, Clone)]
pub struct LayerStackupTiming {
    pub layers: BTreeMap<i32, LayerTimingEntry>,
    pub via_model: ViaDelayModel,
}

impl LayerStackupTiming {
    pub fn jlcpcb_preset(preset: JlcpcbStackupPreset) -> Self {
        let mut layers = BTreeMap::new();
        let mut add = |id: i32, kind: LayerPropagationKind, slow: u64, z_nm: i64| {
            layers.insert(
                id,
                LayerTimingEntry {
                    layer_id: id,
                    kind,
                    delay_lo_fs_per_mm: slow,
                    delay_hi_fs_per_mm: slow,
                    z_elevation_nm: z_nm,
                },
            );
        };
        match preset {
            JlcpcbStackupPreset::Fr4TwoLayer16mm => {
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4FourLayerJlc04161h7628 => {
                // JLC04161H-7628: ~0.21mm prepreg + 1.065mm core + ~0.21mm prepreg (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 210_000);
                add(16, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_390_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4FourLayerJlc04161h3313 => {
                // JLC04161H-3313: ~0.10mm prepreg + 1.265mm core + ~0.10mm prepreg (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 100_000);
                add(16, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_500_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
            JlcpcbStackupPreset::Fr4SixLayerJlc06161h3313 => {
                // JLC06161H-3313 6-layer standard stackup (~1.6mm finish)
                add(1, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 0);
                add(15, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 135_000);
                add(16, LayerPropagationKind::DualStripline, DEFAULT_STRIPLINE_FS_PER_MM, 535_000);
                add(17, LayerPropagationKind::DualStripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_065_000);
                add(18, LayerPropagationKind::Stripline, DEFAULT_STRIPLINE_FS_PER_MM, 1_465_000);
                add(2, LayerPropagationKind::Microstrip, DEFAULT_MICROSTRIP_FS_PER_MM, 1_600_000);
            }
        }
        Self {
            layers,
            via_model: ViaDelayModel::default(),
        }
    }

    pub fn with_layer_override(mut self, entry: LayerTimingEntry) -> Self {
        self.layers.insert(entry.layer_id, entry);
        self
    }

    pub fn with_er_override(
        mut self,
        layer_id: i32,
        kind: LayerPropagationKind,
        er_eff_milli: u32,
        z_elevation_nm: i64,
    ) -> Self {
        let (lo, hi) = delay_fs_per_mm_bounds_from_er_milli(er_eff_milli);
        self.layers.insert(
            layer_id,
            LayerTimingEntry {
                layer_id,
                kind,
                delay_lo_fs_per_mm: lo,
                delay_hi_fs_per_mm: hi,
                z_elevation_nm,
            },
        );
        self
    }

    pub fn with_via_model(mut self, via_model: ViaDelayModel) -> Self {
        self.via_model = via_model;
        self
    }
}

/// Conservative integer delay interval `[lo_fs, hi_fs]` in femtoseconds (1 ps = 1_000 fs).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DelayBoundsFs {
    pub lo_fs: i128,
    pub hi_fs: i128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixedCopperRun {
    pub layer: i32,
    pub len_lo_nm: i128,
    pub len_hi_nm: i128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FixedViaTransition {
    pub from_layer: i32,
    pub to_layer: i32,
    /// Unused through-hole stub length in nm (e.g., `board_thickness - |z(to)-z(from)|` for PTH).
    pub unused_stub_nm: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuneRejectV2 {
    Base(TuneReject),
    MissingStackupLayer(i32),
    ViaStubExcessive {
        layer_from: i32,
        layer_to: i32,
        stub_nm: i64,
        max_stub_nm: i64,
    },
    IntraPairSkewExceeded {
        lane_id: String,
        skew_fs: i128,
        max_skew_fs: i128,
    },
    /// Exact Min-Cut Hall certificate proving why no slot budget partition exists.
    SlotBudgetInfeasible {
        deficient_lanes: Vec<String>,
        saturated_regions: Vec<usize>,
        total_deficit_fs: i128,
    },
    CrossLaneClearanceViolation {
        lane_a: String,
        lane_b: String,
        min_gap_nm: i64,
        required_gap_nm: i64,
    },
}

/// Pure-integer helper: convert milli-scale `er_eff` (e.g. 3_100 = 3.100) to `[lo, hi]` fs/mm.
pub fn delay_fs_per_mm_bounds_from_er_milli(er_eff_milli: u32) -> (u64, u64) {
    // c0^-1 = 3_335.640952 fs/mm -> 3_335_641 in 1e-3 fs/mm
    let base: u128 = 3_335_641u128 * 3_335_641u128;
    let scaled: u128 = base * u128::from(er_eff_milli);
    let q = scaled / 1_000_000_000u128;
    let r = isqrt_floor_u128(q);
    let exact = r * r == q && (scaled % 1_000_000_000u128 == 0);
    let hi = if exact { r } else { r + 1 };
    (r as u64, hi as u64)
}

/// Fail-closed propagation delay accumulator across multi-layer copper runs and vias.
pub fn compute_route_delay_fs(
    runs: &[FixedCopperRun],
    vias: &[FixedViaTransition],
    stackup: &LayerStackupTiming,
) -> Result<DelayBoundsFs, TuneRejectV2> {
    let mut lo: i128 = 0;
    let mut hi: i128 = 0;
    for r in runs {
        let entry = stackup
            .layers
            .get(&r.layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(r.layer))?;
        lo += (r.len_lo_nm * i128::from(entry.delay_lo_fs_per_mm)) / 1_000_000;
        hi += (r.len_hi_nm * i128::from(entry.delay_hi_fs_per_mm) + 999_999) / 1_000_000;
    }
    for v in vias {
        let z_from = stackup
            .layers
            .get(&v.from_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(v.from_layer))?
            .z_elevation_nm;
        let z_to = stackup
            .layers
            .get(&v.to_layer)
            .ok_or(TuneRejectV2::MissingStackupLayer(v.to_layer))?
            .z_elevation_nm;
        if stackup.via_model.max_stub_nm > 0 && v.unused_stub_nm > stackup.via_model.max_stub_nm {
            return Err(TuneRejectV2::ViaStubExcessive {
                layer_from: v.from_layer,
                layer_to: v.to_layer,
                stub_nm: v.unused_stub_nm,
                max_stub_nm: stackup.via_model.max_stub_nm,
            });
        }
        let z_span = i128::from((z_to - z_from).abs());
        let barrel_lo = (z_span * i128::from(stackup.via_model.barrel_fs_per_mm)) / 1_000_000;
        let barrel_hi = (z_span * i128::from(stackup.via_model.barrel_fs_per_mm) + 999_999) / 1_000_000;
        let stub = i128::from(v.unused_stub_nm.max(0));
        let stub_lo = (stub * i128::from(stackup.via_model.stub_extra_fs_per_mm)) / 1_000_000;
        let stub_hi = (stub * i128::from(stackup.via_model.stub_extra_fs_per_mm) + 999_999) / 1_000_000;
        let pad_cap = i128::from(stackup.via_model.pad_cap_fs);
        lo += barrel_lo + stub_lo + pad_cap;
        hi += barrel_hi + stub_hi + pad_cap;
    }
    Ok(DelayBoundsFs { lo_fs: lo, hi_fs: hi })
}
