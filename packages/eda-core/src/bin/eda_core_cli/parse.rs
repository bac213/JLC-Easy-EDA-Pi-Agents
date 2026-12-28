use eda_core::BoundsNm;

pub(crate) fn parse_i64(tok: Option<&str>, field: &str) -> Result<i64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i64>()
        .map_err(|_| format!("invalid i64 for {field}"))
}

pub(crate) fn parse_i32(tok: Option<&str>, field: &str) -> Result<i32, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i32>()
        .map_err(|_| format!("invalid i32 for {field}"))
}

pub(crate) fn parse_u32(tok: Option<&str>, field: &str) -> Result<u32, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<u32>()
        .map_err(|_| format!("invalid u32 for {field}"))
}

pub(crate) fn parse_u64(tok: Option<&str>, field: &str) -> Result<u64, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<u64>()
        .map_err(|_| format!("invalid u64 for {field}"))
}

pub(crate) fn parse_i128(tok: Option<&str>, field: &str) -> Result<i128, String> {
    tok.ok_or_else(|| format!("missing {field}"))?
        .parse::<i128>()
        .map_err(|_| format!("invalid i128 for {field}"))
}

pub(crate) fn parse_f64_fin(tok: Option<&str>, field: &str) -> Result<f64, String> {
    let v = tok
        .ok_or_else(|| format!("missing {field}"))?
        .parse::<f64>()
        .map_err(|_| format!("invalid f64 for {field}"))?;
    if !v.is_finite() {
        return Err(format!("non-finite f64 for {field}"));
    }
    Ok(v)
}

pub(crate) fn parse_f32(tok: Option<&str>, field: &str) -> Result<f32, String> {
    let v = tok
        .ok_or_else(|| format!("missing {field}"))?
        .parse::<f32>()
        .map_err(|_| format!("invalid f32 for {field}"))?;
    if !v.is_finite() {
        return Err(format!("non-finite f32 for {field}"));
    }
    Ok(v)
}

pub(crate) fn parse_box<'a>(mut it: impl Iterator<Item = &'a str>, label: &str) -> Result<BoundsNm, String> {
    Ok(BoundsNm {
        min_x_nm: parse_i64(it.next(), &format!("{label}.min_x"))?,
        min_y_nm: parse_i64(it.next(), &format!("{label}.min_y"))?,
        max_x_nm: parse_i64(it.next(), &format!("{label}.max_x"))?,
        max_y_nm: parse_i64(it.next(), &format!("{label}.max_y"))?,
    })
}

pub(crate) fn sanitize_field(s: &str) -> String {
    s.replace(['\r', '\n', '\t'], " ")
}

/// Lossless IEEE-754 shortest round-trip formatting compatible with both Rust `f64::parse` and JS `Number()`.
pub(crate) fn fmt_ipc_f64(v: f64) -> String {
    if v.is_nan() {
        "NaN".to_string()
    } else if v.is_infinite() {
        if v.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        }
    } else if v == 0.0 {
        "0".to_string()
    } else if v.abs() >= 1e-4 && v.abs() < 1e7 {
        format!("{v}")
    } else {
        format!("{v:e}")
    }
}
