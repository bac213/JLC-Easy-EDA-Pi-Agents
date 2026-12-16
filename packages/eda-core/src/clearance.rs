#![forbid(unsafe_code)]

//! Fast Rust non-Klotski clearance auditor & 10-mil grid spiral free-slot scanner.

use crate::BoundsNm;

#[derive(Debug, Clone)]
pub struct AuditPart {
    pub ref_name: String,
    pub envelope: BoundsNm,
    pub solid: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct AuditFixed {
    pub label: String,
    pub bounds: BoundsNm,
}

#[derive(Debug, Clone)]
pub struct ClearanceRequest {
    pub usable: BoundsNm,
    pub gap_nm: i64,
    pub grid_nm: i64,
    pub fixed: Vec<AuditFixed>,
    pub obstacles: Vec<BoundsNm>,
    pub parts: Vec<AuditPart>,
}

#[derive(Debug, Clone)]
pub struct FreeOffset {
    pub right_mm_x1000: i64,
    pub up_mm_x1000: i64,
}

#[derive(Debug, Clone)]
pub struct ClearanceConflict {
    pub ref_name: String,
    pub collides_with: Vec<String>,
    pub nearest_free: Vec<FreeOffset>,
}

#[inline]
fn clear_box(a: BoundsNm, b: BoundsNm, gap: i64) -> bool {
    a.max_x_nm + gap <= b.min_x_nm
        || b.max_x_nm + gap <= a.min_x_nm
        || a.max_y_nm + gap <= b.min_y_nm
        || b.max_y_nm + gap <= a.min_y_nm
}

#[inline]
fn contains_box(outer: BoundsNm, inner: BoundsNm) -> bool {
    outer.min_x_nm <= inner.min_x_nm
        && outer.min_y_nm <= inner.min_y_nm
        && outer.max_x_nm >= inner.max_x_nm
        && outer.max_y_nm >= inner.max_y_nm
}

#[inline]
fn translate_box(b: BoundsNm, dx: i64, dy: i64) -> BoundsNm {
    BoundsNm {
        min_x_nm: b.min_x_nm + dx,
        min_y_nm: b.min_y_nm + dy,
        max_x_nm: b.max_x_nm + dx,
        max_y_nm: b.max_y_nm + dy,
    }
}

pub fn audit_clearance(req: &ClearanceRequest) -> Vec<ClearanceConflict> {
    let mut conflicts = Vec::new();
    let step_nm = (req.grid_nm.max(50_800)) * 5; // 10 mil exact integer multiple of GRID
    let max_ring = 24i64; // ~6 mm search radius

    for i in 0..req.parts.len() {
        let p = &req.parts[i];
        let mut hits: Vec<String> = Vec::new();

        if !contains_box(req.usable, p.solid) {
            hits.push("板边".to_string());
        }
        for f in &req.fixed {
            if !clear_box(f.bounds, p.envelope, req.gap_nm) && !hits.contains(&f.label) {
                hits.push(f.label.clone());
            }
        }
        if req.obstacles.iter().any(|&o| !clear_box(o, p.solid, req.gap_nm)) {
            hits.push("铜线或障碍".to_string());
        }
        for (j, other) in req.parts.iter().enumerate() {
            if i == j {
                continue;
            }
            if !clear_box(other.envelope, p.envelope, req.gap_nm) && !hits.contains(&other.ref_name) {
                hits.push(other.ref_name.clone());
            }
        }

        if hits.is_empty() {
            continue;
        }

        // Spiral scan on 10-mil grid for up to 3 nearest collision-free offsets
        let mut candidates: Vec<(i128, i64, i64)> = Vec::new();
        for ring in 1..=max_ring {
            for gx in -ring..=ring {
                for gy in -ring..=ring {
                    if gx.abs() != ring && gy.abs() != ring {
                        continue;
                    }
                    let dx = gx * step_nm;
                    let dy = gy * step_nm;
                    let env = translate_box(p.envelope, dx, dy);
                    let sol = translate_box(p.solid, dx, dy);
                    if !contains_box(req.usable, sol) {
                        continue;
                    }
                    if req.fixed.iter().any(|f| !clear_box(f.bounds, env, req.gap_nm)) {
                        continue;
                    }
                    if req.obstacles.iter().any(|&o| !clear_box(o, sol, req.gap_nm)) {
                        continue;
                    }
                    if req
                        .parts
                        .iter()
                        .enumerate()
                        .any(|(j, other)| j != i && !clear_box(other.envelope, env, req.gap_nm))
                    {
                        continue;
                    }
                    let dist_sq = (dx as i128) * (dx as i128) + (dy as i128) * (dy as i128);
                    candidates.push((dist_sq, dx, dy));
                }
            }
            if candidates.len() >= 3 {
                break;
            }
        }
        candidates.sort_by_key(|c| c.0);
        candidates.truncate(3);

        let nearest_free = candidates
            .into_iter()
            .map(|(_, dx, dy)| FreeOffset {
                right_mm_x1000: (dx + if dx >= 0 { 500 } else { -500 }) / 1_000,
                up_mm_x1000: (dy + if dy >= 0 { 500 } else { -500 }) / 1_000,
            })
            .collect();

        conflicts.push(ClearanceConflict {
            ref_name: p.ref_name.clone(),
            collides_with: hits,
            nearest_free,
        });
    }

    conflicts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearance_auditor_finds_overlap_and_exact_10mil_escape_slot() {
        let req = ClearanceRequest {
            usable: BoundsNm { min_x_nm: -10_000_000, min_y_nm: -10_000_000, max_x_nm: 10_000_000, max_y_nm: 10_000_000 },
            gap_nm: 300_000,
            grid_nm: 50_800,
            fixed: vec![AuditFixed {
                label: "U1".into(),
                bounds: BoundsNm { min_x_nm: -2_000_000, min_y_nm: -2_000_000, max_x_nm: 2_000_000, max_y_nm: 2_000_000 },
            }],
            obstacles: vec![],
            parts: vec![AuditPart {
                ref_name: "C1".into(),
                envelope: BoundsNm { min_x_nm: 1_800_000, min_y_nm: -300_000, max_x_nm: 2_800_000, max_y_nm: 300_000 },
                solid: BoundsNm { min_x_nm: 1_800_000, min_y_nm: -300_000, max_x_nm: 2_800_000, max_y_nm: 300_000 },
            }],
        };
        let conflicts = audit_clearance(&req);
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].ref_name, "C1");
        assert!(conflicts[0].collides_with.contains(&"U1".to_string()));
        assert!(!conflicts[0].nearest_free.is_empty());
    }
}
