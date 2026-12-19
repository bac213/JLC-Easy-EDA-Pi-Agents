//! Dual-tier pure safe-Rust direct linear solver for `f64` and `Complex64` MNA systems.
//!
//! Pipeline:
//! 1. Finite & zero-row/zero-col validation (`ZeroPivot` / `NonFiniteStamp`).
//! 2. Exact IEEE-754 power-of-2 Ruiz row/column equilibration (zero mantissa rounding).
//! 3. `N <= SPARSE_THRESHOLD (48)`: Tier-1 L1-resident flat row-major Dense LU with
//!    partial pivoting and automatic Complete Pivoting fallback.
//! 4. `N > SPARSE_THRESHOLD (48)`: Tier-2 CSC LU (Kuhn matching + Tarjan BTF +
//!    Markowitz ordering + Gilbert-Peierls left-looking threshold PP) with strict
//!    full-matrix Dense Complete Pivoting fallback on any pivot failure.
//! 5. Compensated `Dot2` (`mul_add` + `two_sum`) iterative refinement on the ORIGINAL
//!    unscaled matrix, gated by Skeel componentwise backward error + original-scale
//!    normwise residual tolerance.

use crate::mna_spice::{
    ldexp_pow2, unbiased_exp_pos, Complex64, Dot2Acc, LinearSolverConfig, MnaError,
};

/// Automatic switch threshold between Tier-1 Dense LU and Tier-2 Sparse CSC LU.
pub const SPARSE_THRESHOLD: usize = 48;

/// Maximum memory budget (bytes) allowed for materializing a dense matrix (or dense fallback LU).
pub const MAX_DENSE_MATRIX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SolverBackend {
    Auto,
    DensePartial,
    DenseComplete,
    SparseCsc,
}

/// Exact IEEE-754 power-of-2 scalar `2^exp` in pure safe Rust (zero mantissa rounding).
#[inline]
pub fn pow2_f64(exp: i32) -> f64 {
    let clamped = exp.clamp(-1022, 1023);
    f64::from_bits(((clamped + 1023) as u64) << 52)
}

/// Scalar trait unifying real (`f64`) and complex (`Complex64`) direct MNA linear solvers.
pub trait MnaScalar:
    Copy
    + Default
    + PartialEq
    + std::ops::Add<Output = Self>
    + std::ops::AddAssign
    + std::ops::Sub<Output = Self>
    + std::ops::SubAssign
    + std::ops::Mul<Output = Self>
    + std::ops::Div<Output = Self>
    + std::ops::Neg<Output = Self>
{
    fn zero() -> Self;
    fn one() -> Self;
    fn is_finite(self) -> bool;
    fn abs(self) -> f64;
    fn abs_inf(self) -> f64;
    fn scale_f64(self, s: f64) -> Self;
    fn scale_pow2(self, exp: i32) -> Self;
    /// Compute compensated residual `b_i - sum_j a_ij * x_j` and componentwise `|A||x| + |b|` bound
    /// using row-wise power-of-2 exponent scaling to prevent intermediate overflow/underflow.
    /// Returns `(unscaled_residual, abs_res_scaled, bound_scaled, row_scale_exp, valid)`.
    fn dot2_residual_row_scaled(
        b_i: Self,
        row: &[(usize, Self)],
        x: &[Self],
    ) -> (Self, f64, f64, i32, bool);
}

#[inline]
fn row_exponent_shift<T: MnaScalar>(b_i: T, row: &[(usize, T)], x: &[T]) -> Option<Option<i32>> {
    if !b_i.is_finite() {
        return None;
    }
    let mut max_exp: Option<i32> = None;
    let ab = b_i.abs_inf();
    if ab > 0.0 {
        max_exp = Some(unbiased_exp_pos(ab));
    }
    for &(c, a_ic) in row {
        if !a_ic.is_finite() || !x[c].is_finite() {
            return None;
        }
        let aa = a_ic.abs_inf();
        let ax = x[c].abs_inf();
        if aa > 0.0 && ax > 0.0 {
            let ep = unbiased_exp_pos(aa).saturating_add(unbiased_exp_pos(ax)).saturating_add(2);
            max_exp = Some(match max_exp {
                Some(m) => m.max(ep),
                None => ep,
            });
        }
    }
    Some(max_exp)
}

impl MnaScalar for f64 {
    #[inline]
    fn zero() -> Self {
        0.0
    }
    #[inline]
    fn one() -> Self {
        1.0
    }
    #[inline]
    fn is_finite(self) -> bool {
        f64::is_finite(self)
    }
    #[inline]
    fn abs(self) -> f64 {
        f64::abs(self)
    }
    #[inline]
    fn abs_inf(self) -> f64 {
        f64::abs(self)
    }
    #[inline]
    fn scale_f64(self, s: f64) -> Self {
        self * s
    }
    #[inline]
    fn scale_pow2(self, exp: i32) -> Self {
        ldexp_pow2(self, exp)
    }
    #[inline]
    fn dot2_residual_row_scaled(
        b_i: Self,
        row: &[(usize, Self)],
        x: &[Self],
    ) -> (Self, f64, f64, i32, bool) {
        let Some(max_exp_opt) = row_exponent_shift(b_i, row, x) else {
            return (f64::NAN, f64::NAN, f64::NAN, 0, false);
        };
        let Some(max_exp) = max_exp_opt else {
            return (0.0, 0.0, 0.0, 0, true);
        };
        let s_row = if !(-400..=400).contains(&max_exp) {
            -max_exp
        } else {
            0
        };
        let mut acc = Dot2Acc::new(ldexp_pow2(b_i, s_row));
        let mut bound = ldexp_pow2(b_i, s_row).abs();
        if s_row == 0 {
            for &(c, a_ic) in row {
                let xc = x[c];
                acc.add_prod(-a_ic, xc);
                bound += a_ic.abs() * xc.abs();
            }
        } else {
            for &(c, a_ic) in row {
                let xc = x[c];
                let aa = a_ic.abs();
                let ax = xc.abs();
                if aa > 0.0 && ax > 0.0 {
                    let ea = unbiased_exp_pos(aa);
                    let a_s = ldexp_pow2(a_ic, -ea);
                    let x_s = ldexp_pow2(xc, s_row.saturating_add(ea));
                    acc.add_prod(-a_s, x_s);
                    bound += a_s.abs() * x_s.abs();
                }
            }
        }
        let r_s = acc.finish();
        let valid = r_s.is_finite() && bound.is_finite();
        let r_unscaled = ldexp_pow2(r_s, -s_row);
        (r_unscaled, r_s.abs(), bound, s_row, valid)
    }
}

impl MnaScalar for Complex64 {
    #[inline]
    fn zero() -> Self {
        Complex64::ZERO
    }
    #[inline]
    fn one() -> Self {
        Complex64::ONE
    }
    #[inline]
    fn is_finite(self) -> bool {
        Complex64::is_finite(self)
    }
    #[inline]
    fn abs(self) -> f64 {
        Complex64::abs(self)
    }
    #[inline]
    fn abs_inf(self) -> f64 {
        Complex64::abs_inf(self)
    }
    #[inline]
    fn scale_f64(self, s: f64) -> Self {
        self.scale(s)
    }
    #[inline]
    fn scale_pow2(self, exp: i32) -> Self {
        Complex64::scale_pow2(self, exp)
    }
    #[inline]
    fn dot2_residual_row_scaled(
        b_i: Self,
        row: &[(usize, Self)],
        x: &[Self],
    ) -> (Self, f64, f64, i32, bool) {
        let Some(max_exp_opt) = row_exponent_shift(b_i, row, x) else {
            return (Complex64::new(f64::NAN, f64::NAN), f64::NAN, f64::NAN, 0, false);
        };
        let Some(max_exp) = max_exp_opt else {
            return (Complex64::ZERO, 0.0, 0.0, 0, true);
        };
        let s_row = if !(-400..=400).contains(&max_exp) {
            -max_exp
        } else {
            0
        };
        let b_s = b_i.scale_pow2(s_row);
        let mut acc_re = Dot2Acc::new(b_s.re);
        let mut acc_im = Dot2Acc::new(b_s.im);
        let mut bound = b_s.abs();
        if s_row == 0 {
            for &(c, a) in row {
                let xc = x[c];
                acc_re.add_prod(-a.re, xc.re);
                acc_re.add_prod(a.im, xc.im);
                acc_im.add_prod(-a.re, xc.im);
                acc_im.add_prod(-a.im, xc.re);
                bound += a.abs() * xc.abs();
            }
        } else {
            for &(c, a) in row {
                let xc = x[c];
                let aa = a.abs_inf();
                let ax = xc.abs_inf();
                if aa > 0.0 && ax > 0.0 {
                    let ea = unbiased_exp_pos(aa);
                    let a_s = a.scale_pow2(-ea);
                    let x_s = xc.scale_pow2(s_row.saturating_add(ea));
                    acc_re.add_prod(-a_s.re, x_s.re);
                    acc_re.add_prod(a_s.im, x_s.im);
                    acc_im.add_prod(-a_s.re, x_s.im);
                    acc_im.add_prod(-a_s.im, x_s.re);
                    bound += a_s.abs() * x_s.abs();
                }
            }
        }
        let r_s = Complex64::new(acc_re.finish(), acc_im.finish());
        let valid = r_s.is_finite() && bound.is_finite();
        let r_unscaled = r_s.scale_pow2(-s_row);
        (r_unscaled, r_s.abs(), bound, s_row, valid)
    }
}

#[derive(Debug, Clone)]
pub struct DenseMatrix<T: MnaScalar> {
    pub(crate) n: usize,
    pub(crate) data: Vec<T>,
}

impl<T: MnaScalar> DenseMatrix<T> {
    pub fn try_zeros(n: usize) -> Result<Self, MnaError> {
        let elems = n
            .checked_mul(n)
            .ok_or_else(|| MnaError::MemoryBudgetExceeded {
                requested_bytes: usize::MAX,
                budget_bytes: MAX_DENSE_MATRIX_BYTES,
                context: format!("dense matrix dimension overflow (n={n})"),
            })?;
        let bytes = elems
            .checked_mul(std::mem::size_of::<T>())
            .ok_or_else(|| MnaError::MemoryBudgetExceeded {
                requested_bytes: usize::MAX,
                budget_bytes: MAX_DENSE_MATRIX_BYTES,
                context: format!("dense matrix byte size overflow (n={n})"),
            })?;
        if bytes > MAX_DENSE_MATRIX_BYTES {
            return Err(MnaError::MemoryBudgetExceeded {
                requested_bytes: bytes,
                budget_bytes: MAX_DENSE_MATRIX_BYTES,
                context: format!("dense matrix allocation (n={n})"),
            });
        }
        Ok(Self {
            n,
            data: vec![T::zero(); elems],
        })
    }

    pub fn from_row_major(n: usize, data: Vec<T>) -> Result<Self, MnaError> {
        let expected = n
            .checked_mul(n)
            .ok_or_else(|| MnaError::InvalidConfig(format!("DenseMatrix dimension overflow n={n}")))?;
        if data.len() != expected {
            return Err(MnaError::InvalidConfig(format!(
                "DenseMatrix size mismatch: expected {expected} elements for {n}x{n}, got {}",
                data.len()
            )));
        }
        Ok(Self { n, data })
    }

    #[inline]
    pub fn dim(&self) -> usize {
        self.n
    }

    #[inline]
    pub fn data(&self) -> &[T] {
        &self.data
    }

    #[inline]
    pub fn try_get(&self, r: usize, c: usize) -> Option<T> {
        if r < self.n && c < self.n {
            self.data.get(r * self.n + c).copied()
        } else {
            None
        }
    }

    #[inline]
    pub fn try_add_at(&mut self, r: usize, c: usize, val: T) -> Result<(), MnaError> {
        if r >= self.n || c >= self.n {
            return Err(MnaError::InvalidConfig(format!(
                "DenseMatrix index ({r}, {c}) out of bounds for n={}",
                self.n
            )));
        }
        self.data[r * self.n + c] += val;
        Ok(())
    }

    #[inline]
    pub(crate) fn get(&self, r: usize, c: usize) -> T {
        self.data[r * self.n + c]
    }

    #[inline]
    pub(crate) fn add_at(&mut self, r: usize, c: usize, val: T) {
        self.data[r * self.n + c] += val;
    }

    pub fn norm_inf(&self) -> f64 {
        let mut max_row = 0.0f64;
        for r in 0..self.n {
            let mut sum = 0.0f64;
            let base = r * self.n;
            for c in 0..self.n {
                sum += self.data[base + c].abs();
            }
            if !sum.is_finite() {
                return f64::INFINITY;
            }
            if sum > max_row {
                max_row = sum;
            }
        }
        max_row
    }
}

/// Compressed Sparse Column matrix (sorted row indices per column).
#[derive(Debug, Clone)]
pub struct CscMatrix<T: MnaScalar> {
    pub(crate) n: usize,
    pub(crate) col_ptr: Vec<usize>,
    pub(crate) row_idx: Vec<usize>,
    pub(crate) values: Vec<T>,
}

impl<T: MnaScalar> CscMatrix<T> {
    /// Checked constructor validating CSC invariants (pointer bounds, monotonicity, row bounds, finiteness).
    pub fn from_parts(
        n: usize,
        col_ptr: Vec<usize>,
        row_idx: Vec<usize>,
        values: Vec<T>,
    ) -> Result<Self, MnaError> {
        let mat = Self {
            n,
            col_ptr,
            row_idx,
            values,
        };
        mat.validate()?;
        Ok(mat)
    }

    pub fn validate(&self) -> Result<(), MnaError> {
        if self.col_ptr.len() != self.n + 1 {
            return Err(MnaError::InvalidConfig(format!(
                "CSC col_ptr length mismatch: expected {}, got {}",
                self.n + 1,
                self.col_ptr.len()
            )));
        }
        if self.row_idx.len() != self.values.len() {
            return Err(MnaError::InvalidConfig(format!(
                "CSC row_idx/values length mismatch: {} vs {}",
                self.row_idx.len(),
                self.values.len()
            )));
        }
        if self.col_ptr[0] != 0 || self.col_ptr[self.n] != self.row_idx.len() {
            return Err(MnaError::InvalidConfig(format!(
                "CSC col_ptr endpoints invalid: start={}, end={}, nnz={}",
                self.col_ptr[0],
                self.col_ptr[self.n],
                self.row_idx.len()
            )));
        }
        for c in 0..self.n {
            let start = self.col_ptr[c];
            let end = self.col_ptr[c + 1];
            if start > end || end > self.row_idx.len() {
                return Err(MnaError::InvalidConfig(format!(
                    "CSC col_ptr non-monotonic or out of bounds at col {c}: {start}..{end}"
                )));
            }
            for p in start..end {
                let r = self.row_idx[p];
                if r >= self.n {
                    return Err(MnaError::InvalidConfig(format!(
                        "CSC row_idx {r} out of bounds for n={} at col {c}",
                        self.n
                    )));
                }
                if !self.values[p].is_finite() {
                    return Err(MnaError::NonFiniteStamp { row: r, col: c });
                }
            }
        }
        Ok(())
    }

    #[inline]
    pub fn dim(&self) -> usize {
        self.n
    }

    #[inline]
    pub fn col_ptr(&self) -> &[usize] {
        &self.col_ptr
    }

    #[inline]
    pub fn row_idx(&self) -> &[usize] {
        &self.row_idx
    }

    #[inline]
    pub fn values(&self) -> &[T] {
        &self.values
    }

    /// Build a summed CSC matrix from COO triplets `(row, col, val)`, rejecting out-of-bounds indices.
    pub fn from_triplets(n: usize, triplets: &[(usize, usize, T)]) -> Result<Self, MnaError> {
        let mut cols: Vec<Vec<(usize, T)>> = vec![Vec::new(); n];
        for &(r, c, v) in triplets {
            if !v.is_finite() {
                return Err(MnaError::NonFiniteStamp { row: r, col: c });
            }
            if r >= n || c >= n {
                return Err(MnaError::InvalidConfig(format!(
                    "COO triplet index ({r}, {c}) out of bounds for n={n}"
                )));
            }
            if v.abs() > 0.0 {
                cols[c].push((r, v));
            }
        }
        let mut col_ptr = Vec::with_capacity(n + 1);
        let mut row_idx = Vec::new();
        let mut values = Vec::new();
        col_ptr.push(0);
        for mut col in cols {
            col.sort_unstable_by_key(|&(r, _)| r);
            let mut i = 0;
            while i < col.len() {
                let r = col[i].0;
                let mut sum = col[i].1;
                i += 1;
                while i < col.len() && col[i].0 == r {
                    sum += col[i].1;
                    i += 1;
                }
                if !sum.is_finite() {
                    return Err(MnaError::NonFiniteStamp {
                        row: r,
                        col: col_ptr.len() - 1,
                    });
                }
                if sum.abs() > 0.0 {
                    row_idx.push(r);
                    values.push(sum);
                }
            }
            col_ptr.push(row_idx.len());
        }
        Ok(Self {
            n,
            col_ptr,
            row_idx,
            values,
        })
    }

    pub fn from_dense(dense: &DenseMatrix<T>) -> Result<Self, MnaError> {
        let n = dense.n;
        let expected = n
            .checked_mul(n)
            .ok_or_else(|| MnaError::InvalidConfig(format!("DenseMatrix dimension overflow n={n}")))?;
        if dense.data.len() != expected {
            return Err(MnaError::InvalidConfig(format!(
                "DenseMatrix size mismatch: expected {expected}, got {}",
                dense.data.len()
            )));
        }
        let mut col_ptr = Vec::with_capacity(n + 1);
        let mut row_idx = Vec::new();
        let mut values = Vec::new();
        col_ptr.push(0);
        for c in 0..n {
            for r in 0..n {
                let v = dense.get(r, c);
                if !v.is_finite() {
                    return Err(MnaError::NonFiniteStamp { row: r, col: c });
                }
                if v.abs() > 0.0 {
                    row_idx.push(r);
                    values.push(v);
                }
            }
            col_ptr.push(row_idx.len());
        }
        Ok(Self {
            n,
            col_ptr,
            row_idx,
            values,
        })
    }

    pub fn try_to_dense(&self) -> Result<DenseMatrix<T>, MnaError> {
        self.validate()?;
        let mut d = DenseMatrix::try_zeros(self.n)?;
        for c in 0..self.n {
            for p in self.col_ptr[c]..self.col_ptr[c + 1] {
                d.add_at(self.row_idx[p], c, self.values[p]);
            }
        }
        Ok(d)
    }

    pub fn nnz(&self) -> usize {
        self.values.len()
    }

    pub fn norm_inf(&self) -> f64 {
        let mut row_sums = vec![0.0f64; self.n];
        for c in 0..self.n.min(self.col_ptr.len().saturating_sub(1)) {
            let start = self.col_ptr[c];
            let end = self.col_ptr[c + 1].min(self.row_idx.len()).min(self.values.len());
            for p in start..end {
                if let Some(slot) = row_sums.get_mut(self.row_idx[p]) {
                    *slot += self.values[p].abs();
                }
            }
        }
        let mut max_row = 0.0f64;
        for s in row_sums {
            if !s.is_finite() {
                return f64::INFINITY;
            }
            if s > max_row {
                max_row = s;
            }
        }
        max_row
    }

    /// Overflow-safe `(mantissa, exp)` representation of `||A||_inf`.
    fn norm_inf_scaled(&self) -> (f64, i32) {
        let mut max_entry_exp: Option<i32> = None;
        for &v in &self.values {
            let av = v.abs_inf();
            if av > 0.0 && av.is_finite() {
                let e = unbiased_exp_pos(av);
                max_entry_exp = Some(match max_entry_exp {
                    Some(m) => m.max(e),
                    None => e,
                });
            }
        }
        let Some(me) = max_entry_exp else {
            return (0.0, 0);
        };
        let shift = if !(-400..=400).contains(&me) { -me } else { 0 };
        let mut row_sums = vec![0.0f64; self.n];
        for c in 0..self.n {
            for p in self.col_ptr[c]..self.col_ptr[c + 1] {
                row_sums[self.row_idx[p]] += self.values[p].scale_pow2(shift).abs();
            }
        }
        let max_s = row_sums.into_iter().fold(0.0f64, f64::max);
        if max_s <= 0.0 || !max_s.is_finite() {
            return (max_s, -shift);
        }
        let es = unbiased_exp_pos(max_s);
        (ldexp_pow2(max_s, -es), es - shift)
    }

    /// Build row-indexed view (CSR) for fast row-wise `Dot2` original-scale residual calculation.
    fn to_rows(&self) -> Vec<Vec<(usize, T)>> {
        let mut rows = vec![Vec::new(); self.n];
        for c in 0..self.n {
            for p in self.col_ptr[c]..self.col_ptr[c + 1] {
                rows[self.row_idx[p]].push((c, self.values[p]));
            }
        }
        rows
    }
}

#[derive(Debug, Clone)]
pub struct RuizScales {
    pub row: Vec<f64>,
    pub col: Vec<f64>,
    pub row_exp: Vec<i32>,
    pub col_exp: Vec<i32>,
    pub passes: usize,
}

#[derive(Debug, Clone)]
pub struct SolveDiagnostics {
    pub backend_used: SolverBackend,
    pub ruiz_passes: usize,
    pub min_pivot: f64,
    pub max_pivot: f64,
    pub growth: f64,
    /// Equilibrated pivot ratio `(max_pivot / min_pivot) * growth`.
    pub equil_pivot_ratio: f64,
    /// Original-matrix infinity-norm condition estimate accounting for Ruiz row/col scales.
    pub cond_estimate_inf: f64,
    /// Normalized original-scale normwise backward error `||b - Ax||_inf / (||A||_inf ||x||_inf + ||b||_inf)`.
    pub residual_inf: f64,
    /// Original-scale Skeel componentwise backward error `max_i |r_i| / (|A||x| + |b|)_i`.
    pub skeel_bwd_err: f64,
    pub ir_steps: usize,
}

/// Exact power-of-2 Ruiz equilibration on a CSC matrix `B = D_r * A * D_c`.
/// Uses integer exponent accumulation and staged `scale_pow2` so `diag(1e-310, 1)` never overflows `fr * fc`.
fn pow2_ruiz_csc<T: MnaScalar>(
    a: &CscMatrix<T>,
    max_iters: usize,
) -> Result<(CscMatrix<T>, RuizScales), MnaError> {
    let n = a.n;
    let mut b = a.clone();
    let mut d_row_exp = vec![0i32; n];
    let mut d_col_exp = vec![0i32; n];

    // Always validate finiteness and non-zero rows/cols even when max_iters == 0.
    let mut r_norm = vec![0.0f64; n];
    let mut c_norm = vec![0.0f64; n];
    for c in 0..n {
        let mut cn = 0.0f64;
        for p in b.col_ptr[c]..b.col_ptr[c + 1] {
            let v = b.values[p];
            if !v.is_finite() {
                return Err(MnaError::NonFiniteStamp {
                    row: b.row_idx[p],
                    col: c,
                });
            }
            let av = v.abs_inf();
            if av > cn {
                cn = av;
            }
            let r = b.row_idx[p];
            if av > r_norm[r] {
                r_norm[r] = av;
            }
        }
        c_norm[c] = cn;
    }
    for i in 0..n {
        if r_norm[i] == 0.0 || c_norm[i] == 0.0 {
            return Err(MnaError::ZeroPivot {
                pivot_idx: i,
                abs_pivot: 0.0,
            });
        }
    }

    let mut passes = 0usize;
    for iter in 0..max_iters {
        if iter > 0 {
            r_norm.fill(0.0);
            c_norm.fill(0.0);
            for c in 0..n {
                let mut cn = 0.0f64;
                for p in b.col_ptr[c]..b.col_ptr[c + 1] {
                    let av = b.values[p].abs_inf();
                    if av > cn {
                        cn = av;
                    }
                    let r = b.row_idx[p];
                    if av > r_norm[r] {
                        r_norm[r] = av;
                    }
                }
                c_norm[c] = cn;
            }
        }
        let mut changed = false;
        let mut sr_exp = vec![0i32; n];
        let mut sc_exp = vec![0i32; n];
        for i in 0..n {
            if r_norm[i] == 0.0 || !r_norm[i].is_finite() || c_norm[i] == 0.0 || !c_norm[i].is_finite() {
                return Err(MnaError::ScaleOverflow {
                    detail: format!(
                        "Ruiz equilibration row/col norm out of range at index {i} (r={:.3e}, c={:.3e})",
                        r_norm[i], c_norm[i]
                    ),
                });
            }
            let er = unbiased_exp_pos(r_norm[i]);
            let ec = unbiased_exp_pos(c_norm[i]);
            let raw_shr = -(er / 2);
            let raw_shc = -(ec / 2);
            let target_r = (d_row_exp[i].saturating_add(raw_shr)).clamp(-1020, 1020);
            let target_c = (d_col_exp[i].saturating_add(raw_shc)).clamp(-1020, 1020);
            let shr = target_r - d_row_exp[i];
            let shc = target_c - d_col_exp[i];
            if shr != 0 {
                sr_exp[i] = shr;
                changed = true;
            }
            if shc != 0 {
                sc_exp[i] = shc;
                changed = true;
            }
        }
        if !changed {
            break;
        }
        passes += 1;
        for i in 0..n {
            d_row_exp[i] += sr_exp[i];
            d_col_exp[i] += sc_exp[i];
        }
        for c in 0..n {
            let ec = sc_exp[c];
            for p in b.col_ptr[c]..b.col_ptr[c + 1] {
                let r = b.row_idx[p];
                let prev = b.values[p];
                let prev_nz = prev.abs_inf() > 0.0;
                let total_shift = sr_exp[r].saturating_add(ec);
                let scaled = prev.scale_pow2(total_shift);
                if !scaled.is_finite() || (prev_nz && scaled.abs_inf() == 0.0) {
                    return Err(MnaError::ScaleOverflow {
                        detail: format!(
                            "Ruiz scaling overflow/underflow at ({r}, {c}) with shift 2^{total_shift}"
                        ),
                    });
                }
                b.values[p] = scaled;
            }
        }
    }

    let d_row: Vec<f64> = d_row_exp.iter().map(|&e| pow2_f64(e)).collect();
    let d_col: Vec<f64> = d_col_exp.iter().map(|&e| pow2_f64(e)).collect();

    Ok((
        b,
        RuizScales {
            row: d_row,
            col: d_col,
            row_exp: d_row_exp,
            col_exp: d_col_exp,
            passes,
        },
    ))
}

#[derive(Debug, Clone)]
struct DenseLu<T: MnaScalar> {
    n: usize,
    lu: Vec<T>,
    row_perm: Vec<usize>,
    col_perm: Vec<usize>,
    used_complete: bool,
    min_pivot: f64,
    max_pivot: f64,
    growth: f64,
}

impl<T: MnaScalar> DenseLu<T> {
    fn factor_partial(mat: &DenseMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        let n = mat.n;
        let mut lu = mat.data.clone();
        let mut row_perm: Vec<usize> = (0..n).collect();
        let col_perm: Vec<usize> = (0..n).collect();
        let norm_inf = mat.norm_inf();
        let max_entry = lu.iter().map(|v| v.abs()).fold(0.0f64, f64::max);
        let p_abs = 64.0 * f64::EPSILON * norm_inf.max(1.0);

        let mut min_piv = f64::INFINITY;
        let mut max_piv = 0.0f64;
        let mut max_u = max_entry;

        for k in 0..n {
            let mut best_r = k;
            let mut best_v = 0.0f64;
            for r in k..n {
                let v = lu[r * n + k].abs();
                if v > best_v {
                    best_v = v;
                    best_r = r;
                }
            }
            if best_v == 0.0 || !best_v.is_finite() {
                return Err(MnaError::ZeroPivot {
                    pivot_idx: k,
                    abs_pivot: best_v,
                });
            }
            if best_v <= p_abs {
                if norm_inf > 1e3 {
                    return Err(MnaError::NearSingular {
                        pivot_idx: k,
                        min_pivot: best_v,
                        max_pivot: max_piv.max(best_v),
                        growth: if max_entry > 0.0 { max_u / max_entry } else { 1.0 },
                    });
                }
                return Err(MnaError::ZeroPivot {
                    pivot_idx: k,
                    abs_pivot: best_v,
                });
            }
            if best_r != k {
                row_perm.swap(k, best_r);
                for c in 0..n {
                    lu.swap(k * n + c, best_r * n + c);
                }
            }
            let piv = lu[k * n + k];
            let ap = piv.abs();
            if ap < min_piv {
                min_piv = ap;
            }
            if ap > max_piv {
                max_piv = ap;
            }
            if ap < cfg.pivot_relative * max_piv {
                return Err(MnaError::NearSingular {
                    pivot_idx: k,
                    min_pivot: min_piv,
                    max_pivot: max_piv,
                    growth: if max_entry > 0.0 { max_u / max_entry } else { 1.0 },
                });
            }
            for r in (k + 1)..n {
                let m = lu[r * n + k] / piv;
                if !m.is_finite() {
                    return Err(MnaError::ZeroPivot {
                        pivot_idx: k,
                        abs_pivot: ap,
                    });
                }
                lu[r * n + k] = m;
                let row_r = r * n;
                let row_k = k * n;
                for c in (k + 1)..n {
                    let nv = lu[row_r + c] - m * lu[row_k + c];
                    lu[row_r + c] = nv;
                    let anv = nv.abs();
                    if anv > max_u {
                        max_u = anv;
                    }
                }
            }
        }

        let growth = if max_entry > 0.0 {
            max_u / max_entry
        } else {
            1.0
        };
        if max_piv == 0.0 || min_piv / max_piv < cfg.singularity_tol {
            return Err(MnaError::NearSingular {
                pivot_idx: n.saturating_sub(1),
                min_pivot: min_piv,
                max_pivot: max_piv,
                growth,
            });
        }

        Ok(Self {
            n,
            lu,
            row_perm,
            col_perm,
            used_complete: false,
            min_pivot: min_piv,
            max_pivot: max_piv,
            growth,
        })
    }

    fn factor_complete(mat: &DenseMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        let n = mat.n;
        let mut lu = mat.data.clone();
        let mut row_perm: Vec<usize> = (0..n).collect();
        let mut col_perm: Vec<usize> = (0..n).collect();
        let norm_inf = mat.norm_inf();
        let max_entry = lu.iter().map(|v| v.abs()).fold(0.0f64, f64::max);
        let p_abs = 64.0 * f64::EPSILON * norm_inf.max(1.0);

        let mut min_piv = f64::INFINITY;
        let mut max_piv = 0.0f64;
        let mut max_u = max_entry;

        for k in 0..n {
            let mut best_r = k;
            let mut best_c = k;
            let mut best_v = 0.0f64;
            for r in k..n {
                let base = r * n;
                for c in k..n {
                    let v = lu[base + c].abs();
                    if v > best_v {
                        best_v = v;
                        best_r = r;
                        best_c = c;
                    }
                }
            }
            if best_v == 0.0 || !best_v.is_finite() {
                return Err(MnaError::ZeroPivot {
                    pivot_idx: k,
                    abs_pivot: best_v,
                });
            }
            if best_v <= p_abs {
                if norm_inf > 1e3 {
                    return Err(MnaError::NearSingular {
                        pivot_idx: k,
                        min_pivot: best_v,
                        max_pivot: max_piv.max(best_v),
                        growth: if max_entry > 0.0 { max_u / max_entry } else { 1.0 },
                    });
                }
                return Err(MnaError::ZeroPivot {
                    pivot_idx: k,
                    abs_pivot: best_v,
                });
            }
            if best_r != k {
                row_perm.swap(k, best_r);
                for c in 0..n {
                    lu.swap(k * n + c, best_r * n + c);
                }
            }
            if best_c != k {
                col_perm.swap(k, best_c);
                for r in 0..n {
                    lu.swap(r * n + k, r * n + best_c);
                }
            }
            let piv = lu[k * n + k];
            let ap = piv.abs();
            if ap < min_piv {
                min_piv = ap;
            }
            if ap > max_piv {
                max_piv = ap;
            }
            for r in (k + 1)..n {
                let m = lu[r * n + k] / piv;
                if !m.is_finite() {
                    return Err(MnaError::ZeroPivot {
                        pivot_idx: k,
                        abs_pivot: ap,
                    });
                }
                lu[r * n + k] = m;
                let row_r = r * n;
                let row_k = k * n;
                for c in (k + 1)..n {
                    let nv = lu[row_r + c] - m * lu[row_k + c];
                    lu[row_r + c] = nv;
                    let anv = nv.abs();
                    if anv > max_u {
                        max_u = anv;
                    }
                }
            }
        }

        let growth = if max_entry > 0.0 {
            max_u / max_entry
        } else {
            1.0
        };
        if max_piv == 0.0 || min_piv / max_piv < cfg.singularity_tol {
            return Err(MnaError::NearSingular {
                pivot_idx: n.saturating_sub(1),
                min_pivot: min_piv,
                max_pivot: max_piv,
                growth,
            });
        }

        Ok(Self {
            n,
            lu,
            row_perm,
            col_perm,
            used_complete: true,
            min_pivot: min_piv,
            max_pivot: max_piv,
            growth,
        })
    }

    fn solve_in_place(&self, rhs: &[T]) -> Vec<T> {
        let n = self.n;
        let mut y = vec![T::zero(); n];
        for i in 0..n {
            y[i] = rhs[self.row_perm[i]];
        }
        // Forward substitution (unit lower triangular L)
        for i in 1..n {
            let mut sum = y[i];
            let base = i * n;
            for j in 0..i {
                sum -= self.lu[base + j] * y[j];
            }
            y[i] = sum;
        }
        // Back substitution (upper triangular U)
        for i in (0..n).rev() {
            let mut sum = y[i];
            let base = i * n;
            for j in (i + 1)..n {
                sum -= self.lu[base + j] * y[j];
            }
            y[i] = sum / self.lu[base + i];
        }
        if !self.used_complete {
            return y;
        }
        // Invert column permutation: x[col_perm[j]] = y[j]
        let mut x = vec![T::zero(); n];
        for j in 0..n {
            x[self.col_perm[j]] = y[j];
        }
        x
    }
}

// ---------------------------------------------------------------------------
// Tier-2 Lightweight Sparse CSC LU (Kuhn + Tarjan BTF + Markowitz + Gilbert-Peierls)
// ---------------------------------------------------------------------------

/// Maximum cardinality bipartite matching (Kuhn augmenting path) placing nonzeros on diagonal.
/// Returns `row_for_col[c] = r` (such that `A[r, c] != 0`) if structurally nonsingular.
fn max_bipartite_matching<T: MnaScalar>(a: &CscMatrix<T>) -> Option<Vec<usize>> {
    let n = a.n;
    let mut col_of_row = vec![usize::MAX; n];
    let mut row_of_col = vec![usize::MAX; n];
    // Greedy initial matching preferring natural diagonal first.
    for c in 0..n {
        for p in a.col_ptr[c]..a.col_ptr[c + 1] {
            let r = a.row_idx[p];
            if r == c && col_of_row[r] == usize::MAX {
                col_of_row[r] = c;
                row_of_col[c] = r;
                break;
            }
        }
    }
    for c in 0..n {
        if row_of_col[c] != usize::MAX {
            continue;
        }
        for p in a.col_ptr[c]..a.col_ptr[c + 1] {
            let r = a.row_idx[p];
            if col_of_row[r] == usize::MAX {
                col_of_row[r] = c;
                row_of_col[c] = r;
                break;
            }
        }
    }

    // Iterative Kuhn augmenting paths for unmatched columns.
    let mut seen = vec![0usize; n];
    let mut parent_col = vec![usize::MAX; n];
    let mut parent_row = vec![usize::MAX; n];
    let mut queue = std::collections::VecDeque::new();
    let mut stamp = 0usize;

    for start_c in 0..n {
        if row_of_col[start_c] != usize::MAX {
            continue;
        }
        stamp += 1;
        queue.clear();
        queue.push_back(start_c);
        let mut found_row = usize::MAX;

        'bfs: while let Some(c) = queue.pop_front() {
            for p in a.col_ptr[c]..a.col_ptr[c + 1] {
                let r = a.row_idx[p];
                if seen[r] == stamp {
                    continue;
                }
                seen[r] = stamp;
                parent_col[r] = c;
                let next_c = col_of_row[r];
                if next_c == usize::MAX {
                    found_row = r;
                    break 'bfs;
                }
                parent_row[next_c] = r;
                queue.push_back(next_c);
            }
        }
        if found_row == usize::MAX {
            return None;
        }
        let mut r = found_row;
        while r != usize::MAX {
            let c = parent_col[r];
            let prev_r = row_of_col[c];
            col_of_row[r] = c;
            row_of_col[c] = r;
            r = prev_r;
        }
    }
    Some(row_of_col)
}

/// Iterative Tarjan SCC returning blocks in Block Lower Triangular (BLT) order.
fn tarjan_scc_blt(n: usize, adj: &[Vec<usize>]) -> Vec<Vec<usize>> {
    let mut index = vec![usize::MAX; n];
    let mut lowlink = vec![0usize; n];
    let mut on_stack = vec![false; n];
    let mut tarjan_stack = Vec::with_capacity(n);
    let mut call_stack: Vec<(usize, usize)> = Vec::with_capacity(n);
    let mut cur_idx = 0usize;
    let mut blocks = Vec::new();

    for start in 0..n {
        if index[start] != usize::MAX {
            continue;
        }
        index[start] = cur_idx;
        lowlink[start] = cur_idx;
        cur_idx += 1;
        tarjan_stack.push(start);
        on_stack[start] = true;
        call_stack.push((start, 0));

        while let Some((v, next_e)) = call_stack.last_mut() {
            let v_node = *v;
            if *next_e < adj[v_node].len() {
                let w = adj[v_node][*next_e];
                *next_e += 1;
                if index[w] == usize::MAX {
                    index[w] = cur_idx;
                    lowlink[w] = cur_idx;
                    cur_idx += 1;
                    tarjan_stack.push(w);
                    on_stack[w] = true;
                    call_stack.push((w, 0));
                } else if on_stack[w] && index[w] < lowlink[v_node] {
                    lowlink[v_node] = index[w];
                }
            } else {
                call_stack.pop();
                if let Some(&(parent, _)) = call_stack.last() {
                    if lowlink[v_node] < lowlink[parent] {
                        lowlink[parent] = lowlink[v_node];
                    }
                }
                if lowlink[v_node] == index[v_node] {
                    let mut scc = Vec::new();
                    while let Some(w) = tarjan_stack.pop() {
                        on_stack[w] = false;
                        scc.push(w);
                        if w == v_node {
                            break;
                        }
                    }
                    blocks.push(scc);
                }
            }
        }
    }
    blocks
}

/// Markowitz-inspired greedy minimum-degree ordering on a diagonal block's sparsity pattern.
fn markowitz_block_order<T: MnaScalar>(blk: &CscMatrix<T>) -> Vec<usize> {
    let m = blk.n;
    let mut row_deg = vec![0usize; m];
    let mut col_deg = vec![0usize; m];
    for c in 0..m {
        col_deg[c] = blk.col_ptr[c + 1] - blk.col_ptr[c];
        for p in blk.col_ptr[c]..blk.col_ptr[c + 1] {
            row_deg[blk.row_idx[p]] += 1;
        }
    }
    let mut order: Vec<usize> = (0..m).collect();
    order.sort_by_key(|&i| {
        let r = row_deg[i].saturating_sub(1);
        let c = col_deg[i].saturating_sub(1);
        (r * c, r + c, i)
    });
    order
}

#[derive(Debug, Clone)]
struct GpSparseBlockLu<T: MnaScalar> {
    m: usize,
    sym_order: Vec<usize>,
    perm: Vec<usize>,
    l_rows: Vec<Vec<usize>>,
    l_vals: Vec<Vec<T>>,
    u_rows: Vec<Vec<usize>>,
    u_vals: Vec<Vec<T>>,
    u_diag: Vec<T>,
    min_pivot: f64,
    max_pivot: f64,
    growth: f64,
}

impl<T: MnaScalar> GpSparseBlockLu<T> {
    fn factor(blk: &CscMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        let m = blk.n;
        let sym_order = markowitz_block_order(blk);
        let mut inv_order = vec![0usize; m];
        for (new_i, &old_i) in sym_order.iter().enumerate() {
            inv_order[old_i] = new_i;
        }

        // Build symmetrically permuted CSC columns for A_ord[i, j] = blk[sym_order[i], sym_order[j]].
        let mut cols: Vec<Vec<(usize, T)>> = vec![Vec::new(); m];
        let mut max_entry = 0.0f64;
        for new_c in 0..m {
            let old_c = sym_order[new_c];
            let col = &mut cols[new_c];
            for p in blk.col_ptr[old_c]..blk.col_ptr[old_c + 1] {
                let v = blk.values[p];
                let av = v.abs();
                if av > max_entry {
                    max_entry = av;
                }
                col.push((inv_order[blk.row_idx[p]], v));
            }
            col.sort_unstable_by_key(|&(r, _)| r);
        }

        let norm_inf = blk.norm_inf();
        let p_abs = 64.0 * f64::EPSILON * norm_inf.max(1.0);

        let mut l_rows: Vec<Vec<usize>> = vec![Vec::new(); m];
        let mut l_vals: Vec<Vec<T>> = vec![Vec::new(); m];
        let mut u_rows: Vec<Vec<usize>> = vec![Vec::new(); m];
        let mut u_vals: Vec<Vec<T>> = vec![Vec::new(); m];
        let mut u_diag = vec![T::zero(); m];
        let mut pinv = vec![usize::MAX; m];
        let mut perm = vec![0usize; m];

        let mut x = vec![T::zero(); m];
        let mut x_mark = vec![0usize; m];
        let mut dfs_mark = vec![0usize; m];
        let mut touched = Vec::with_capacity(m);
        let mut reach = Vec::with_capacity(m);
        let mut dfs_stack: Vec<(usize, usize)> = Vec::with_capacity(m);

        let mut min_piv = f64::INFINITY;
        let mut max_piv = 0.0f64;
        let mut max_u = max_entry;

        for k in 0..m {
            let tag = k + 1;
            touched.clear();
            reach.clear();

            for &(r, v) in &cols[k] {
                x[r] = v;
                x_mark[r] = tag;
                touched.push(r);
                let jp = pinv[r];
                if jp != usize::MAX && dfs_mark[jp] != tag {
                    dfs_mark[jp] = tag;
                    dfs_stack.push((jp, 0));
                    while let Some((j_cur, next_p)) = dfs_stack.last_mut() {
                        let jc = *j_cur;
                        if *next_p < l_rows[jc].len() {
                            let row_i = l_rows[jc][*next_p];
                            *next_p += 1;
                            let j_next = pinv[row_i];
                            if j_next != usize::MAX && dfs_mark[j_next] != tag {
                                dfs_mark[j_next] = tag;
                                dfs_stack.push((j_next, 0));
                            }
                        } else {
                            dfs_stack.pop();
                            reach.push(jc);
                        }
                    }
                }
            }
            reach.reverse();

            // Left-looking sparse triangular solve L * x_u = a_k.
            for &j in &reach {
                let xj = x[perm[j]];
                if xj.abs() == 0.0 {
                    continue;
                }
                for idx in 0..l_rows[j].len() {
                    let row_i = l_rows[j][idx];
                    if x_mark[row_i] != tag {
                        x_mark[row_i] = tag;
                        x[row_i] = T::zero();
                        touched.push(row_i);
                    }
                    let nv = x[row_i] - l_vals[j][idx] * xj;
                    x[row_i] = nv;
                    let anv = nv.abs();
                    if anv > max_u {
                        max_u = anv;
                    }
                }
            }

            // Split touched into U (already pivoted) and pivot candidates (unpivoted).
            let mut max_cand = 0.0f64;
            let mut r_max = usize::MAX;
            for &r in &touched {
                let jp = pinv[r];
                if jp != usize::MAX {
                    let vr = x[r];
                    if vr.abs() > 0.0 {
                        u_rows[k].push(jp);
                        u_vals[k].push(vr);
                    }
                } else {
                    let av = x[r].abs();
                    if av > max_cand {
                        max_cand = av;
                        r_max = r;
                    }
                }
            }

            if r_max == usize::MAX || max_cand <= p_abs || !max_cand.is_finite() {
                return Err(MnaError::ZeroPivot {
                    pivot_idx: k,
                    abs_pivot: max_cand,
                });
            }

            // Threshold partial pivoting: prefer diagonal row `k` if it satisfies threshold `u`.
            let r_piv = if pinv[k] == usize::MAX
                && x_mark[k] == tag
                && x[k].abs() >= cfg.pivot_threshold * max_cand
            {
                k
            } else {
                r_max
            };

            let piv = x[r_piv];
            let ap = piv.abs();
            if ap < min_piv {
                min_piv = ap;
            }
            if ap > max_piv {
                max_piv = ap;
            }
            pinv[r_piv] = k;
            perm[k] = r_piv;
            u_diag[k] = piv;

            for &r in &touched {
                if pinv[r] == usize::MAX {
                    let vr = x[r];
                    if vr.abs() > 0.0 {
                        let lv = vr / piv;
                        if !lv.is_finite() {
                            return Err(MnaError::ZeroPivot {
                                pivot_idx: k,
                                abs_pivot: ap,
                            });
                        }
                        l_rows[k].push(r);
                        l_vals[k].push(lv);
                    }
                }
                x[r] = T::zero();
            }
        }

        let growth = if max_entry > 0.0 {
            max_u / max_entry
        } else {
            1.0
        };
        if max_piv == 0.0 || min_piv / max_piv < cfg.singularity_tol || growth > 1e8 {
            return Err(MnaError::NearSingular {
                pivot_idx: m.saturating_sub(1),
                min_pivot: min_piv,
                max_pivot: max_piv,
                growth,
            });
        }

        // Convert L row indices into permuted step indices once so solves need zero indirection.
        for j in 0..m {
            for r in &mut l_rows[j] {
                *r = pinv[*r];
            }
        }

        Ok(Self {
            m,
            sym_order,
            perm,
            l_rows,
            l_vals,
            u_rows,
            u_vals,
            u_diag,
            min_pivot: min_piv,
            max_pivot: max_piv,
            growth,
        })
    }

    fn solve_in_place(&self, rhs: &[T]) -> Vec<T> {
        let m = self.m;
        let mut y = vec![T::zero(); m];
        // Apply sym_order then pivot row permutation.
        for k in 0..m {
            y[k] = rhs[self.sym_order[self.perm[k]]];
        }
        // Forward solve L * y = P * rhs (column-oriented).
        for j in 0..m {
            let yj = y[j];
            if yj.abs() == 0.0 {
                continue;
            }
            for idx in 0..self.l_rows[j].len() {
                y[self.l_rows[j][idx]] -= self.l_vals[j][idx] * yj;
            }
        }
        // Back solve U * z = y (column-oriented).
        for k in (0..m).rev() {
            let zk = y[k] / self.u_diag[k];
            y[k] = zk;
            if zk.abs() == 0.0 {
                continue;
            }
            for idx in 0..self.u_rows[k].len() {
                y[self.u_rows[k][idx]] -= self.u_vals[k][idx] * zk;
            }
        }
        // Unpermute sym_order back to block-local column indices.
        let mut z = vec![T::zero(); m];
        for new_c in 0..m {
            z[self.sym_order[new_c]] = y[new_c];
        }
        z
    }
}

#[derive(Debug, Clone)]
enum BtfBlockSolver<T: MnaScalar> {
    Dense(DenseLu<T>),
    Sparse(GpSparseBlockLu<T>),
}

#[derive(Debug, Clone)]
struct BtfSparseLu<T: MnaScalar> {
    n: usize,
    match_row: Vec<usize>,
    blocks: Vec<Vec<usize>>,
    block_solvers: Vec<BtfBlockSolver<T>>,
    /// For each block `b`, off-diagonal row dependencies `(local_row, global_col, val)` where `global_col` belongs to an earlier block.
    off_diag_rows: Vec<Vec<(usize, usize, T)>>,
    min_pivot: f64,
    max_pivot: f64,
    growth: f64,
}

impl<T: MnaScalar> BtfSparseLu<T> {
    fn factor(b_mat: &CscMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        let n = b_mat.n;
        let match_row = max_bipartite_matching(b_mat).ok_or(MnaError::ZeroPivot {
            pivot_idx: 0,
            abs_pivot: 0.0,
        })?;
        // inv_match_row[orig_r] = matched_col index `i` so M[i, j] = B[match_row[i], j] has diagonal M[i, i] != 0.
        let mut inv_match = vec![0usize; n];
        for (i, &orig_r) in match_row.iter().enumerate() {
            inv_match[orig_r] = i;
        }

        // Build row-adjacency graph of M (`i -> j` if `M[i, j] != 0`).
        let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        for j in 0..n {
            for p in b_mat.col_ptr[j]..b_mat.col_ptr[j + 1] {
                let i = inv_match[b_mat.row_idx[p]];
                if i != j {
                    adj[i].push(j);
                }
            }
        }
        let blocks = tarjan_scc_blt(n, &adj);

        let mut node_block = vec![0usize; n];
        let mut node_local = vec![0usize; n];
        for (bid, blk) in blocks.iter().enumerate() {
            for (loc, &u) in blk.iter().enumerate() {
                node_block[u] = bid;
                node_local[u] = loc;
            }
        }

        let mut blk_triplets: Vec<Vec<(usize, usize, T)>> = vec![Vec::new(); blocks.len()];
        let mut off_diag_rows: Vec<Vec<(usize, usize, T)>> = vec![Vec::new(); blocks.len()];

        for j in 0..n {
            let bj = node_block[j];
            let lj = node_local[j];
            for p in b_mat.col_ptr[j]..b_mat.col_ptr[j + 1] {
                let i = inv_match[b_mat.row_idx[p]];
                let bi = node_block[i];
                let li = node_local[i];
                let v = b_mat.values[p];
                if bi == bj {
                    blk_triplets[bi].push((li, lj, v));
                } else {
                    off_diag_rows[bi].push((li, j, v));
                }
            }
        }

        let mut block_solvers = Vec::with_capacity(blocks.len());
        let mut min_piv = f64::INFINITY;
        let mut max_piv = 0.0f64;
        let mut max_growth = 1.0f64;

        for (bid, blk) in blocks.iter().enumerate() {
            let m = blk.len();
            let csc_blk = CscMatrix::from_triplets(m, &blk_triplets[bid])?;
            if m <= 16 {
                let dense_blk = csc_blk.try_to_dense()?;
                let lu = DenseLu::factor_partial(&dense_blk, cfg)
                    .or_else(|_| DenseLu::factor_complete(&dense_blk, cfg))?;
                min_piv = min_piv.min(lu.min_pivot);
                max_piv = max_piv.max(lu.max_pivot);
                max_growth = max_growth.max(lu.growth);
                block_solvers.push(BtfBlockSolver::Dense(lu));
            } else {
                let lu = GpSparseBlockLu::factor(&csc_blk, cfg)?;
                min_piv = min_piv.min(lu.min_pivot);
                max_piv = max_piv.max(lu.max_pivot);
                max_growth = max_growth.max(lu.growth);
                block_solvers.push(BtfBlockSolver::Sparse(lu));
            }
        }

        Ok(Self {
            n,
            match_row,
            blocks,
            block_solvers,
            off_diag_rows,
            min_pivot: min_piv,
            max_pivot: max_piv,
            growth: max_growth,
        })
    }

    fn solve_in_place(&self, rhs: &[T]) -> Vec<T> {
        let mut x = vec![T::zero(); self.n];
        for (bid, blk) in self.blocks.iter().enumerate() {
            let m = blk.len();
            let mut local_rhs = vec![T::zero(); m];
            for (li, &gi) in blk.iter().enumerate() {
                local_rhs[li] = rhs[self.match_row[gi]];
            }
            for &(li, gj, val) in &self.off_diag_rows[bid] {
                local_rhs[li] -= val * x[gj];
            }
            let local_x = match &self.block_solvers[bid] {
                BtfBlockSolver::Dense(lu) => lu.solve_in_place(&local_rhs),
                BtfBlockSolver::Sparse(lu) => lu.solve_in_place(&local_rhs),
            };
            for (li, &gj) in blk.iter().enumerate() {
                x[gj] = local_x[li];
            }
        }
        x
    }
}

#[derive(Debug, Clone)]
enum FactorCore<T: MnaScalar> {
    Dense(DenseLu<T>),
    Sparse(BtfSparseLu<T>),
}

/// Reusable factored linear system with exact Pow2-Ruiz scaling and original-scale `Dot2` IR.
#[derive(Debug, Clone)]
pub struct LinearFactor<T: MnaScalar> {
    n: usize,
    orig_rows: Vec<Vec<(usize, T)>>,
    orig_norm_scaled: (f64, i32),
    scales: RuizScales,
    core: FactorCore<T>,
    backend_used: SolverBackend,
    min_pivot: f64,
    max_pivot: f64,
    growth: f64,
}

impl<T: MnaScalar> LinearFactor<T> {
    /// Factor a sparse CSC matrix using the dual-tier Pow2-Ruiz + Dense/CSC pipeline.
    pub fn factor_csc(a: &CscMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        a.validate()?;
        let n = a.n;
        if n == 0 {
            return Err(MnaError::InvalidConfig("empty linear system (n=0)".to_string()));
        }
        let orig_norm_scaled = a.norm_inf_scaled();
        let (equil, scales) = pow2_ruiz_csc(a, cfg.ruiz_max_iters)?;
        let n_f64 = n as f64;
        let fill_ratio = (equil.nnz() as f64) / (n_f64 * n_f64);

        let want_sparse = match cfg.backend {
            SolverBackend::SparseCsc => true,
            SolverBackend::DensePartial | SolverBackend::DenseComplete => false,
            SolverBackend::Auto => n > cfg.sparse_threshold && fill_ratio <= 0.25,
        };

        let (core, backend_used, min_pivot, max_pivot, growth) = if want_sparse {
            match BtfSparseLu::factor(&equil, cfg) {
                Ok(sp) => {
                    let (mp, xp, g) = (sp.min_pivot, sp.max_pivot, sp.growth);
                    (FactorCore::Sparse(sp), SolverBackend::SparseCsc, mp, xp, g)
                }
                Err(_) => {
                    // Codex A §4.2 mandatory safety rule: never cross-block pivot silently;
                    // fall back to full-matrix Dense Complete Pivoting LU on equilibrated matrix
                    // subject to MAX_DENSE_MATRIX_BYTES memory budget.
                    let dense = equil.try_to_dense()?;
                    let lu = DenseLu::factor_complete(&dense, cfg)?;
                    let (mp, xp, g) = (lu.min_pivot, lu.max_pivot, lu.growth);
                    (
                        FactorCore::Dense(lu),
                        SolverBackend::DenseComplete,
                        mp,
                        xp,
                        g,
                    )
                }
            }
        } else {
            let dense = equil.try_to_dense()?;
            let lu = match cfg.backend {
                SolverBackend::DenseComplete => DenseLu::factor_complete(&dense, cfg)?,
                _ => match DenseLu::factor_partial(&dense, cfg) {
                    Ok(p) => p,
                    Err(e) => {
                        if cfg.backend == SolverBackend::DensePartial {
                            return Err(e);
                        }
                        DenseLu::factor_complete(&dense, cfg)?
                    }
                },
            };
            let b_used = if lu.used_complete {
                SolverBackend::DenseComplete
            } else {
                SolverBackend::DensePartial
            };
            let (mp, xp, g) = (lu.min_pivot, lu.max_pivot, lu.growth);
            (FactorCore::Dense(lu), b_used, mp, xp, g)
        };

        Ok(Self {
            n,
            orig_rows: a.to_rows(),
            orig_norm_scaled,
            scales,
            core,
            backend_used,
            min_pivot,
            max_pivot,
            growth,
        })
    }

    /// Factor a dense matrix directly via the exact same Pow2-Ruiz + fallback pipeline.
    pub fn factor_dense(a: &DenseMatrix<T>, cfg: &LinearSolverConfig) -> Result<Self, MnaError> {
        let csc = CscMatrix::from_dense(a)?;
        Self::factor_csc(&csc, cfg)
    }

    pub fn backend_used(&self) -> SolverBackend {
        self.backend_used
    }

    pub fn ruiz_scales(&self) -> &RuizScales {
        &self.scales
    }

    fn solve_with_core(&self, core: &FactorCore<T>, rhs: &[T]) -> Vec<T> {
        let mut b_scaled = vec![T::zero(); self.n];
        for i in 0..self.n {
            b_scaled[i] = rhs[i].scale_pow2(self.scales.row_exp[i]);
        }
        let y = match core {
            FactorCore::Dense(lu) => lu.solve_in_place(&b_scaled),
            FactorCore::Sparse(lu) => lu.solve_in_place(&b_scaled),
        };
        let mut x = vec![T::zero(); self.n];
        for i in 0..self.n {
            x[i] = y[i].scale_pow2(self.scales.col_exp[i]);
        }
        x
    }

    /// Compute original-scale residual `r = b - A * x` via overflow-safe exponent-scaled `Dot2`,
    /// normwise backward error `eta_inf`, and Skeel componentwise backward error `omega_skeel`.
    /// Returns `(res, eta_inf, skeel, valid)` where `valid == false` if any term overflowed/became NaN.
    fn original_residual(&self, rhs: &[T], x: &[T]) -> (Vec<T>, f64, f64, bool) {
        let mut res = vec![T::zero(); self.n];
        let mut max_x = 0.0f64;
        let mut max_b = 0.0f64;
        let mut skeel = 0.0f64;
        let mut best_r: Option<(f64, i32)> = None;

        for i in 0..self.n {
            let ax = x[i].abs();
            let ab = rhs[i].abs();
            if !ax.is_finite() || !ab.is_finite() {
                return (res, f64::INFINITY, f64::INFINITY, false);
            }
            if ax > max_x {
                max_x = ax;
            }
            if ab > max_b {
                max_b = ab;
            }
        }

        for i in 0..self.n {
            let (ri, abs_r_s, bound_s, s_row, valid) =
                T::dot2_residual_row_scaled(rhs[i], &self.orig_rows[i], x);
            if !valid || !abs_r_s.is_finite() || !bound_s.is_finite() {
                return (res, f64::INFINITY, f64::INFINITY, false);
            }
            res[i] = ri;
            if abs_r_s > 0.0 {
                let er = unbiased_exp_pos(abs_r_s);
                let cand = (ldexp_pow2(abs_r_s, -er), er.saturating_sub(s_row));
                best_r = Some(match best_r {
                    None => cand,
                    Some(cur) => {
                        if cand.1 > cur.1 || (cand.1 == cur.1 && cand.0 > cur.0) {
                            cand
                        } else {
                            cur
                        }
                    }
                });
            }
            if bound_s > 0.0 {
                let s = abs_r_s / bound_s;
                if !s.is_finite() {
                    return (res, f64::INFINITY, f64::INFINITY, false);
                }
                if s > skeel {
                    skeel = s;
                }
            } else if abs_r_s > 0.0 {
                skeel = f64::INFINITY;
            }
        }

        let eta_inf = match best_r {
            None => 0.0,
            Some((r_mant, r_exp)) => {
                // Overflow-safe denom = ||A||_inf * max_x + max_b
                let (a_mant, a_exp) = self.orig_norm_scaled;
                let term_ax = if a_mant > 0.0 && max_x > 0.0 {
                    let ex = unbiased_exp_pos(max_x);
                    let m = a_mant * ldexp_pow2(max_x, -ex);
                    let em = unbiased_exp_pos(m);
                    Some((ldexp_pow2(m, -em), a_exp.saturating_add(ex).saturating_add(em)))
                } else {
                    None
                };
                let term_b = if max_b > 0.0 {
                    let eb = unbiased_exp_pos(max_b);
                    Some((ldexp_pow2(max_b, -eb), eb))
                } else {
                    None
                };
                match (term_ax, term_b) {
                    (None, None) => ldexp_pow2(r_mant, r_exp),
                    (Some((dm, de)), None) | (None, Some((dm, de))) => {
                        ldexp_pow2(r_mant / dm, r_exp.saturating_sub(de))
                    }
                    (Some((m1, e1)), Some((m2, e2))) => {
                        let e_hi = e1.max(e2);
                        let den_m = ldexp_pow2(m1, e1.saturating_sub(e_hi))
                            + ldexp_pow2(m2, e2.saturating_sub(e_hi));
                        ldexp_pow2(r_mant / den_m, r_exp.saturating_sub(e_hi))
                    }
                }
            }
        };

        if !eta_inf.is_finite() || !skeel.is_finite() {
            return (res, f64::INFINITY, f64::INFINITY, false);
        }
        (res, eta_inf, skeel, true)
    }

    fn run_ir_on_core(
        &self,
        core: &FactorCore<T>,
        rhs: &[T],
        cfg: &LinearSolverConfig,
    ) -> Result<(Vec<T>, f64, f64, usize), MnaError> {
        let mut x = self.solve_with_core(core, rhs);
        if !x.iter().all(|v| v.is_finite()) {
            return Err(MnaError::ResidualTooLarge {
                residual_inf: f64::INFINITY,
                skeel_bwd_err: f64::INFINITY,
                tolerance: cfg.residual_tol,
            });
        }

        let (mut res, mut eta_inf, mut skeel, mut valid) = self.original_residual(rhs, &x);
        if !valid {
            return Err(MnaError::ResidualTooLarge {
                residual_inf: eta_inf,
                skeel_bwd_err: skeel,
                tolerance: cfg.residual_tol,
            });
        }
        let mut ir_steps = 0usize;

        for _ in 0..cfg.ir_max_steps {
            if skeel <= 2.0 * f64::EPSILON && eta_inf <= 2.0 * f64::EPSILON {
                break;
            }
            if !res.iter().all(|v| v.is_finite()) {
                break;
            }
            let dx = self.solve_with_core(core, &res);
            if !dx.iter().all(|v| v.is_finite()) {
                break;
            }
            let mut x_cand = vec![T::zero(); self.n];
            for i in 0..self.n {
                x_cand[i] = x[i] + dx[i];
            }
            if !x_cand.iter().all(|v| v.is_finite()) {
                break;
            }
            let (res_cand, eta_cand, skeel_cand, valid_cand) =
                self.original_residual(rhs, &x_cand);
            if !valid_cand {
                break;
            }
            // Skeel componentwise backward error gate: accept ONLY if genuinely improved.
            if skeel_cand < skeel || (skeel_cand <= skeel * 1.01 && eta_cand < eta_inf) {
                x = x_cand;
                res = res_cand;
                eta_inf = eta_cand;
                skeel = skeel_cand;
                valid = true;
                ir_steps += 1;
            } else {
                break;
            }
        }

        if !valid {
            return Err(MnaError::ResidualTooLarge {
                residual_inf: f64::INFINITY,
                skeel_bwd_err: f64::INFINITY,
                tolerance: cfg.residual_tol,
            });
        }
        Ok((x, eta_inf, skeel, ir_steps))
    }

    fn build_equilibrated_dense(&self) -> Result<DenseMatrix<T>, MnaError> {
        let mut d = DenseMatrix::try_zeros(self.n)?;
        for r in 0..self.n {
            let er = self.scales.row_exp[r];
            for &(c, a_rc) in &self.orig_rows[r] {
                let total_shift = er.saturating_add(self.scales.col_exp[c]);
                let v = a_rc.scale_pow2(total_shift);
                if !v.is_finite() {
                    return Err(MnaError::ScaleOverflow {
                        detail: format!("equilibrated dense rebuild overflow at ({r}, {c})"),
                    });
                }
                d.add_at(r, c, v);
            }
        }
        Ok(d)
    }

    fn compute_cond_estimates(
        &self,
        min_pivot: f64,
        max_pivot: f64,
        growth: f64,
    ) -> (f64, f64) {
        let equil_pivot_ratio = if min_pivot > 0.0 && min_pivot.is_finite() {
            (max_pivot / min_pivot) * growth
        } else {
            f64::INFINITY
        };
        let cond_est = if min_pivot > 0.0 && min_pivot.is_finite() {
            let (a_mant, a_exp) = self.orig_norm_scaled;
            if a_mant <= 0.0 {
                equil_pivot_ratio
            } else {
                let max_r_exp = self.scales.row_exp.iter().copied().max().unwrap_or(0);
                let max_c_exp = self.scales.col_exp.iter().copied().max().unwrap_or(0);
                let inv_piv_scale = growth.max(1.0) / min_pivot;
                let est = ldexp_pow2(
                    a_mant * inv_piv_scale,
                    a_exp.saturating_add(max_r_exp).saturating_add(max_c_exp),
                );
                est.max(equil_pivot_ratio)
            }
        } else {
            f64::INFINITY
        };
        (equil_pivot_ratio, cond_est)
    }

    /// Solve `A * x = rhs` with `Dot2` compensated iterative refinement + dual `(eta_inf, skeel)` gate.
    /// If IR stagnates above tolerance in `Auto` mode on a non-complete-pivoting factor,
    /// retries with full Dense Complete Pivoting (subject to memory budget) before failing.
    pub fn solve(&self, rhs: &[T], cfg: &LinearSolverConfig) -> Result<(Vec<T>, SolveDiagnostics), MnaError> {
        if rhs.len() != self.n {
            return Err(MnaError::InvalidConfig("rhs length mismatch".to_string()));
        }
        for (i, v) in rhs.iter().enumerate() {
            if !v.is_finite() {
                return Err(MnaError::NonFiniteStamp { row: i, col: 0 });
            }
        }

        let (mut x, mut eta_inf, mut skeel, mut ir_steps) =
            self.run_ir_on_core(&self.core, rhs, cfg)?;
        let mut backend_used = self.backend_used;
        let mut min_pivot = self.min_pivot;
        let mut max_pivot = self.max_pivot;
        let mut growth = self.growth;

        let passes_gate = |eta: f64, sk: f64| -> bool {
            eta.is_finite() && sk.is_finite() && eta <= cfg.residual_tol && sk <= cfg.residual_tol
        };

        if !passes_gate(eta_inf, skeel)
            && backend_used != SolverBackend::DenseComplete
            && cfg.backend == SolverBackend::Auto
        {
            if let Ok(equil_dense) = self.build_equilibrated_dense() {
                if let Ok(cp_lu) = DenseLu::factor_complete(&equil_dense, cfg) {
                    let cp_mp = cp_lu.min_pivot;
                    let cp_xp = cp_lu.max_pivot;
                    let cp_g = cp_lu.growth;
                    let cp_core = FactorCore::Dense(cp_lu);
                    if let Ok((x_cp, eta_cp, skeel_cp, ir_cp)) =
                        self.run_ir_on_core(&cp_core, rhs, cfg)
                    {
                        if passes_gate(eta_cp, skeel_cp)
                            || (skeel_cp < skeel && eta_cp <= eta_inf * 1.01)
                        {
                            x = x_cp;
                            eta_inf = eta_cp;
                            skeel = skeel_cp;
                            ir_steps = ir_cp;
                            backend_used = SolverBackend::DenseComplete;
                            min_pivot = cp_mp;
                            max_pivot = cp_xp;
                            growth = cp_g;
                        }
                    }
                }
            }
        }

        if !passes_gate(eta_inf, skeel) {
            return Err(MnaError::ResidualTooLarge {
                residual_inf: eta_inf,
                skeel_bwd_err: skeel,
                tolerance: cfg.residual_tol,
            });
        }

        let (equil_pivot_ratio, cond_est) =
            self.compute_cond_estimates(min_pivot, max_pivot, growth);

        Ok((
            x,
            SolveDiagnostics {
                backend_used,
                ruiz_passes: self.scales.passes,
                min_pivot,
                max_pivot,
                growth,
                equil_pivot_ratio,
                cond_estimate_inf: cond_est,
                residual_inf: eta_inf,
                skeel_bwd_err: skeel,
                ir_steps,
            },
        ))
    }
}
