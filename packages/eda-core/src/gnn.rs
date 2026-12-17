#![forbid(unsafe_code)]

//! Zero-dependency pure-Rust ONNX Opset-17 `SubcircuitGNN` inference engine +
//! local topology template vector retriever.
//!
//! Directly parses standard ONNX protobuf (`ModelProto` -> `GraphProto` -> `TensorProto`)
//! from `subcircuit_gnn.onnx` with zero external crates and `#![forbid(unsafe_code)]`,
//! auto-discovering `hidden_dim`, `num_layers`, and transposed MatMul weights so drop-in
//! scaled `.onnx` checkpoints work without recompiling Rust.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const NODE_FEAT_DIM: usize = 32;
pub const NUM_RELATIONS: usize = 4;
pub const PAIR_FEAT_DIM: usize = 16;
pub const PAIR_FEAT_DIM_V2: usize = 20;
pub const NUM_ROLES: usize = 10;
pub const GRAPH_EMB_DIM: usize = 64;

pub const ROLE_NAMES: [&str; NUM_ROLES] = [
    "hf_decoupling",
    "bulk_decoupling",
    "rc_lc_filter_feed",
    "diff_pair_leg",
    "diff_bridge_cap",
    "xtal_load_cap",
    "dcdc_power_loop",
    "esd_protection",
    "pull_bias_series",
    "other",
];

pub const ORIENT_NAMES: [&str; 3] = ["radial_inward", "radial_outward", "tangential"];

#[derive(Debug, Clone)]
pub struct GnnPairInput {
    pub passive_idx: i64,
    pub ic_idx: i64,
    pub net_idx: i64,
    /// Supports 16-dim (v1 pure-PCB) or 20-dim (v2/v2.1 pure-PCB + 4-dim schematic proximity).
    pub feats: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct GnnInferRequest {
    pub node_feats: Vec<[f32; NODE_FEAT_DIM]>,
    /// Directed `(relation_idx, row_idx, col_idx)` binary adjacency entries (0..num_relations).
    pub edges: Vec<(usize, usize, usize)>,
    pub pairs: Vec<GnnPairInput>,
    pub top_k: usize,
}

#[derive(Debug, Clone)]
pub struct TemplateMatch {
    pub rank: usize,
    pub score: f32,
    pub emb_cos: f32,
    pub hist_cos: f32,
    pub raw_json_line: String,
}

#[derive(Debug, Clone)]
pub struct NodePlacementPrior {
    /// Raw Head 4 outputs from ONNX (`len == 6` for v2, or `>= 6` for v2.1).
    pub raw: Vec<f32>,
    /// Predicted pad-to-pad distance from owner IC pin (`expm1(clamp(raw[0], 0..5))`).
    pub pred_dist_mm: f32,
    /// 0 = radial_inward, 1 = radial_outward, 2 = tangential.
    pub orient_argmax: usize,
    pub orient_probs: [f32; 3],
    /// Normalized RC/LC series chain rank (`0.0` innermost near IC pin -> `1.0` outermost).
    pub chain_rank_norm: f32,
    /// Probability that passive is placed on the same copper layer as owner IC.
    pub same_layer_prob: f32,
}

#[derive(Debug, Clone)]
pub struct GnnModelInfo {
    pub arch: &'static str,
    pub hidden_dim: usize,
    pub num_layers: usize,
    pub num_relations: usize,
    pub num_heads: usize,
    pub pair_feat_dim: usize,
    pub prior_dim: usize,
    pub template_count: usize,
}

#[derive(Debug, Clone)]
pub struct GnnInferResult {
    pub role_logits: Vec<[f32; NUM_ROLES]>,
    pub role_probs: Vec<[f32; NUM_ROLES]>,
    pub role_argmax: Vec<usize>,
    pub ownership_logits: Vec<f32>,
    pub ownership_probs: Vec<f32>,
    pub graph_embedding: [f32; GRAPH_EMB_DIM],
    pub placement_priors: Vec<NodePlacementPrior>,
    pub templates: Vec<TemplateMatch>,
    pub model_info: GnnModelInfo,
    pub elapsed_us: u64,
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency ONNX Protobuf Reader (ModelProto / GraphProto / TensorProto)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct RawTensor {
    dims: Vec<usize>,
    data: Vec<f32>,
}

struct ProtoCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ProtoCursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    fn read_varint(&mut self) -> Result<u64, String> {
        let mut out = 0u64;
        let mut shift = 0u32;
        loop {
            if self.pos >= self.buf.len() {
                return Err("unexpected EOF in protobuf varint".to_string());
            }
            let b = self.buf[self.pos];
            self.pos += 1;
            out |= ((b & 0x7f) as u64) << shift;
            if (b & 0x80) == 0 {
                return Ok(out);
            }
            shift += 7;
            if shift >= 64 {
                return Err("protobuf varint overflow".to_string());
            }
        }
    }

    fn read_bytes(&mut self) -> Result<&'a [u8], String> {
        let len = self.read_varint()? as usize;
        let end = self
            .pos
            .checked_add(len)
            .ok_or_else(|| "protobuf length overflow".to_string())?;
        if end > self.buf.len() {
            return Err("unexpected EOF in protobuf bytes".to_string());
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    fn read_fixed32(&mut self) -> Result<u32, String> {
        if self.pos + 4 > self.buf.len() {
            return Err("unexpected EOF in protobuf fixed32".to_string());
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }

    fn skip_field(&mut self, wire_type: u64) -> Result<(), String> {
        match wire_type {
            0 => {
                let _ = self.read_varint()?;
                Ok(())
            }
            1 => {
                if self.pos + 8 > self.buf.len() {
                    return Err("unexpected EOF skipping fixed64".to_string());
                }
                self.pos += 8;
                Ok(())
            }
            2 => {
                let _ = self.read_bytes()?;
                Ok(())
            }
            5 => {
                let _ = self.read_fixed32()?;
                Ok(())
            }
            other => Err(format!("unsupported protobuf wire type {other}")),
        }
    }
}

fn parse_tensor_proto(buf: &[u8]) -> Result<Option<(String, RawTensor)>, String> {
    let mut cur = ProtoCursor::new(buf);
    let mut dims = Vec::new();
    let mut data_type = 0u64;
    let mut name = String::new();
    let mut float_data = Vec::new();
    let mut raw_data: Option<&[u8]> = None;

    while !cur.eof() {
        let tag = cur.read_varint()?;
        let field = tag >> 3;
        let wire = tag & 0x7;
        match (field, wire) {
            (1, 0) => dims.push(cur.read_varint()? as usize),
            (1, 2) => {
                let packed = cur.read_bytes()?;
                let mut pc = ProtoCursor::new(packed);
                while !pc.eof() {
                    dims.push(pc.read_varint()? as usize);
                }
            }
            (2, 0) => data_type = cur.read_varint()?,
            (4, 5) => float_data.push(f32::from_bits(cur.read_fixed32()?)),
            (4, 2) => {
                let packed = cur.read_bytes()?;
                if packed.len() % 4 != 0 {
                    return Err("misaligned packed float_data".to_string());
                }
                for chunk in packed.chunks_exact(4) {
                    float_data.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                }
            }
            (8, 2) => {
                let bytes = cur.read_bytes()?;
                name = String::from_utf8(bytes.to_vec())
                    .map_err(|e| format!("invalid utf-8 tensor name: {e}"))?;
            }
            (9, 2) => raw_data = Some(cur.read_bytes()?),
            _ => cur.skip_field(wire)?,
        }
    }

    // Only keep FLOAT (data_type == 1) initializer tensors.
    if data_type != 1 || name.is_empty() {
        return Ok(None);
    }

    let data = if let Some(raw) = raw_data {
        if raw.len() % 4 != 0 {
            return Err(format!("misaligned raw_data for tensor {name}"));
        }
        let mut out = Vec::with_capacity(raw.len() / 4);
        for chunk in raw.chunks_exact(4) {
            out.push(f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
        }
        out
    } else {
        float_data
    };

    let expected_len: usize = dims.iter().product::<usize>().max(1);
    if !dims.is_empty() && data.len() != expected_len {
        return Err(format!(
            "tensor {name} element count {} != product({dims:?})",
            data.len()
        ));
    }

    Ok(Some((name, RawTensor { dims, data })))
}

struct RawNode {
    op_type: String,
    inputs: Vec<String>,
    outputs: Vec<String>,
}

fn parse_node_proto(buf: &[u8]) -> Result<RawNode, String> {
    let mut cur = ProtoCursor::new(buf);
    let mut op_type = String::new();
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    while !cur.eof() {
        let tag = cur.read_varint()?;
        let field = tag >> 3;
        let wire = tag & 0x7;
        match (field, wire) {
            (1, 2) => {
                let s = std::str::from_utf8(cur.read_bytes()?)
                    .map_err(|e| format!("invalid node input utf8: {e}"))?;
                inputs.push(s.to_string());
            }
            (2, 2) => {
                let s = std::str::from_utf8(cur.read_bytes()?)
                    .map_err(|e| format!("invalid node output utf8: {e}"))?;
                outputs.push(s.to_string());
            }
            (4, 2) => {
                let s = std::str::from_utf8(cur.read_bytes()?)
                    .map_err(|e| format!("invalid op_type utf8: {e}"))?;
                op_type = s.to_string();
            }
            _ => cur.skip_field(wire)?,
        }
    }
    Ok(RawNode {
        op_type,
        inputs,
        outputs,
    })
}

fn load_onnx_graph(onnx_path: &Path) -> Result<(HashMap<String, RawTensor>, Vec<RawNode>), String> {
    let bytes = fs::read(onnx_path)
        .map_err(|e| format!("failed to read onnx file {}: {e}", onnx_path.display()))?;
    let mut cur = ProtoCursor::new(&bytes);
    let mut graph_bytes: Option<&[u8]> = None;
    while !cur.eof() {
        let tag = cur.read_varint()?;
        let field = tag >> 3;
        let wire = tag & 0x7;
        if field == 7 && wire == 2 {
            graph_bytes = Some(cur.read_bytes()?);
        } else {
            cur.skip_field(wire)?;
        }
    }
    let gbuf = graph_bytes.ok_or_else(|| "ONNX ModelProto missing graph field".to_string())?;
    let mut gcur = ProtoCursor::new(gbuf);
    let mut tensors = HashMap::new();
    let mut nodes = Vec::new();
    while !gcur.eof() {
        let tag = gcur.read_varint()?;
        let field = tag >> 3;
        let wire = tag & 0x7;
        match (field, wire) {
            (1, 2) => nodes.push(parse_node_proto(gcur.read_bytes()?)?),
            (5, 2) => {
                if let Some((name, t)) = parse_tensor_proto(gcur.read_bytes()?)? {
                    tensors.insert(name, t);
                }
            }
            _ => gcur.skip_field(wire)?,
        }
    }
    // Resolve PyTorch ONNX deduplication `Identity` aliases (e.g., norm_local.bias -> norm_attn.bias).
    loop {
        let mut changed = false;
        for node in &nodes {
            if node.op_type == "Identity" && node.inputs.len() == 1 && node.outputs.len() == 1 {
                let src = &node.inputs[0];
                let dst = &node.outputs[0];
                if !tensors.contains_key(dst) {
                    if let Some(t) = tensors.get(src).cloned() {
                        tensors.insert(dst.clone(), t);
                        changed = true;
                    }
                }
            }
        }
        if !changed {
            break;
        }
    }
    Ok((tensors, nodes))
}

// ---------------------------------------------------------------------------
// SubcircuitGNN Weights & Dense Linear Algebra
// ---------------------------------------------------------------------------

struct LinearWeights {
    out_dim: usize,
    in_dim: usize,
    /// Stored row-major as `[in_dim, out_dim]` so `out[o] += x_k * weight[k, o]`
    /// auto-vectorizes into contiguous SIMD FMA lanes without floating-point reduction stalls.
    weight_io: Vec<f32>,
    bias: Vec<f32>,
}

impl LinearWeights {
    fn from_tensors(
        tensors: &HashMap<String, RawTensor>,
        weight_key: &str,
        bias_key: &str,
        expected_out: usize,
        expected_in: usize,
    ) -> Result<Self, String> {
        let w = tensors
            .get(weight_key)
            .ok_or_else(|| format!("missing ONNX initializer {weight_key}"))?;
        let b = tensors
            .get(bias_key)
            .ok_or_else(|| format!("missing ONNX initializer {bias_key}"))?;
        if b.dims != [expected_out] {
            return Err(format!(
                "bias {bias_key} dims {:?} != [{expected_out}]",
                b.dims
            ));
        }
        let is_pytorch_linear_param = weight_key.ends_with(".weight");
        let weight_io = if is_pytorch_linear_param && w.dims == [expected_out, expected_in] {
            transpose_2d(&w.data, expected_out, expected_in)
        } else if w.dims == [expected_in, expected_out] {
            w.data.clone()
        } else if w.dims == [expected_out, expected_in] {
            transpose_2d(&w.data, expected_out, expected_in)
        } else {
            return Err(format!(
                "weight {weight_key} dims {:?} incompatible with ({expected_out}, {expected_in})",
                w.dims
            ));
        };
        Ok(Self {
            out_dim: expected_out,
            in_dim: expected_in,
            weight_io,
            bias: b.data.clone(),
        })
    }

    #[inline]
    fn apply_row(&self, input: &[f32], output: &mut [f32]) {
        debug_assert_eq!(input.len(), self.in_dim);
        debug_assert_eq!(output.len(), self.out_dim);
        output.copy_from_slice(&self.bias);
        let od = self.out_dim;
        for (k, &x) in input.iter().enumerate() {
            let w_row = &self.weight_io[k * od..(k + 1) * od];
            for (dst, &w) in output.iter_mut().zip(w_row.iter()) {
                *dst += x * w;
            }
        }
    }

    fn apply_batch(&self, inputs: &[f32], n_rows: usize) -> Vec<f32> {
        let od = self.out_dim;
        let id = self.in_dim;
        let mut out = vec![0.0f32; n_rows * od];
        // Process 4 rows at once so each `weight_io[k]` cache line serves 4 rows
        let mut r = 0usize;
        while r + 4 <= n_rows {
            let (o0, rest) = out[r * od..(r + 4) * od].split_at_mut(od);
            let (o1, rest) = rest.split_at_mut(od);
            let (o2, o3) = rest.split_at_mut(od);
            o0.copy_from_slice(&self.bias);
            o1.copy_from_slice(&self.bias);
            o2.copy_from_slice(&self.bias);
            o3.copy_from_slice(&self.bias);
            let i0 = &inputs[r * id..(r + 1) * id];
            let i1 = &inputs[(r + 1) * id..(r + 2) * id];
            let i2 = &inputs[(r + 2) * id..(r + 3) * id];
            let i3 = &inputs[(r + 3) * id..(r + 4) * id];
            for k in 0..id {
                let w_row = &self.weight_io[k * od..(k + 1) * od];
                let (x0, x1, x2, x3) = (i0[k], i1[k], i2[k], i3[k]);
                for o in 0..od {
                    let w = w_row[o];
                    o0[o] += x0 * w;
                    o1[o] += x1 * w;
                    o2[o] += x2 * w;
                    o3[o] += x3 * w;
                }
            }
            r += 4;
        }
        while r < n_rows {
            self.apply_row(&inputs[r * id..(r + 1) * id], &mut out[r * od..(r + 1) * od]);
            r += 1;
        }
        out
    }
}

fn transpose_2d(src: &[f32], rows: usize, cols: usize) -> Vec<f32> {
    let mut dst = vec![0.0f32; rows * cols];
    for r in 0..rows {
        for c in 0..cols {
            dst[c * rows + r] = src[r * cols + c];
        }
    }
    dst
}

struct LayerNormWeights {
    dim: usize,
    weight: Vec<f32>,
    bias: Vec<f32>,
    eps: f32,
}

impl LayerNormWeights {
    fn from_tensors(
        tensors: &HashMap<String, RawTensor>,
        prefix: &str,
        dim: usize,
    ) -> Result<Self, String> {
        let w_key = format!("{prefix}.weight");
        let b_key = format!("{prefix}.bias");
        let w = tensors
            .get(&w_key)
            .ok_or_else(|| format!("missing ONNX initializer {w_key}"))?;
        let b = tensors
            .get(&b_key)
            .ok_or_else(|| format!("missing ONNX initializer {b_key}"))?;
        if w.dims != [dim] || b.dims != [dim] {
            return Err(format!("norm {prefix} dims mismatch: {:?} / {:?}", w.dims, b.dims));
        }
        Ok(Self {
            dim,
            weight: w.data.clone(),
            bias: b.data.clone(),
            eps: 1e-5,
        })
    }

    fn apply_inplace(&self, buf: &mut [f32], n_rows: usize) {
        let inv_d = 1.0 / (self.dim as f32);
        for r in 0..n_rows {
            let row = &mut buf[r * self.dim..(r + 1) * self.dim];
            let mean: f32 = row.iter().copied().sum::<f32>() * inv_d;
            let mut var = 0.0f32;
            for &x in row.iter() {
                let d = x - mean;
                var += d * d;
            }
            let inv_std = 1.0 / (var * inv_d + self.eps).sqrt();
            for i in 0..self.dim {
                row[i] = (row[i] - mean) * inv_std * self.weight[i] + self.bias[i];
            }
        }
    }
}

struct MpnnLayerWeights {
    msg_proj: LinearWeights,
    gate_proj: LinearWeights,
    norm1: LayerNormWeights,
    ffn1: LinearWeights,
    ffn2: LinearWeights,
    norm2: LayerNormWeights,
}

struct GpsLayerWeights {
    msg_proj: LinearWeights,
    gate_proj: LinearWeights,
    norm_local: LayerNormWeights,
    q_proj: LinearWeights,
    k_proj: LinearWeights,
    v_proj: LinearWeights,
    edge_bias: Vec<f32>,
    num_heads: usize,
    head_dim: usize,
    attn_out_proj: LinearWeights,
    norm_attn: LayerNormWeights,
    ffn1: LinearWeights,
    ffn2: LinearWeights,
    norm_ffn: LayerNormWeights,
}

enum GnnLayerWeights {
    Mpnn(MpnnLayerWeights),
    Gps(GpsLayerWeights),
}

struct PriorHeadWeights {
    prior_dim: usize,
    prior_fc1: LinearWeights,
    prior_norm: LayerNormWeights,
    prior_fc2: LinearWeights,
}

struct GnnWeights {
    arch: &'static str,
    hidden_dim: usize,
    num_relations: usize,
    num_heads: usize,
    pair_feat_dim: usize,
    input_proj: LinearWeights,
    input_norm: LayerNormWeights,
    layers: Vec<GnnLayerWeights>,
    role_fc1: LinearWeights,
    role_norm: LayerNormWeights,
    role_fc2: LinearWeights,
    own_fc1: LinearWeights,
    own_norm: LayerNormWeights,
    own_fc2: LinearWeights,
    own_fc3: LinearWeights,
    graph_fc1: LinearWeights,
    prior_head: Option<PriorHeadWeights>,
}

impl GnnWeights {
    fn from_onnx(onnx_path: &Path) -> Result<Self, String> {
        let (tensors, nodes) = load_onnx_graph(onnx_path)?;
        let inp_w = tensors
            .get("input_proj.weight")
            .ok_or_else(|| "ONNX missing input_proj.weight".to_string())?;
        if inp_w.dims.len() != 2 || inp_w.dims[1] != NODE_FEAT_DIM {
            return Err(format!(
                "unexpected input_proj.weight dims {:?}, expected [H, {NODE_FEAT_DIM}]",
                inp_w.dims
            ));
        }
        let h = inp_w.dims[0];
        let input_proj = LinearWeights::from_tensors(
            &tensors,
            "input_proj.weight",
            "input_proj.bias",
            h,
            NODE_FEAT_DIM,
        )?;
        let input_norm = LayerNormWeights::from_tensors(&tensors, "input_norm", h)?;

        let first_msg = tensors
            .get("layers.0.msg_proj.weight")
            .ok_or_else(|| "ONNX missing layers.0.msg_proj.weight".to_string())?;
        if first_msg.dims.len() != 2 {
            return Err(format!(
                "unexpected layers.0.msg_proj.weight dims {:?}",
                first_msg.dims
            ));
        }
        let msg_in = if first_msg.dims[0] == h {
            first_msg.dims[1]
        } else if first_msg.dims[1] == h {
            first_msg.dims[0]
        } else {
            return Err(format!(
                "layers.0.msg_proj.weight dims {:?} incompatible with H={h}",
                first_msg.dims
            ));
        };
        if msg_in < h * 2 || msg_in % h != 0 {
            return Err(format!(
                "cannot infer num_relations from msg_proj in_dim={msg_in} with H={h}"
            ));
        }
        let num_relations = (msg_in / h) - 1;

        let is_gps = tensors.contains_key("layers.0.q_proj.weight");
        let mut detected_heads = 0usize;
        let mut layers = Vec::new();
        let mut idx = 0usize;
        while tensors.contains_key(&format!("layers.{idx}.msg_proj.weight")) {
            let p = format!("layers.{idx}");
            let ffn_w = tensors
                .get(&format!("{p}.ffn1.weight"))
                .ok_or_else(|| format!("missing {p}.ffn1.weight"))?;
            let ffn_dim = if ffn_w.dims.len() == 2 && ffn_w.dims[1] == h {
                ffn_w.dims[0]
            } else if ffn_w.dims.len() == 2 && ffn_w.dims[0] == h {
                ffn_w.dims[1]
            } else {
                return Err(format!("unexpected {p}.ffn1.weight dims {:?}", ffn_w.dims));
            };
            let msg_proj = LinearWeights::from_tensors(
                &tensors,
                &format!("{p}.msg_proj.weight"),
                &format!("{p}.msg_proj.bias"),
                h,
                h * (num_relations + 1),
            )?;
            let gate_proj = LinearWeights::from_tensors(
                &tensors,
                &format!("{p}.gate_proj.weight"),
                &format!("{p}.gate_proj.bias"),
                h,
                h * 2,
            )?;
            let ffn1 = LinearWeights::from_tensors(
                &tensors,
                &format!("{p}.ffn1.weight"),
                &format!("{p}.ffn1.bias"),
                ffn_dim,
                h,
            )?;
            let ffn2 = LinearWeights::from_tensors(
                &tensors,
                &format!("{p}.ffn2.weight"),
                &format!("{p}.ffn2.bias"),
                h,
                ffn_dim,
            )?;
            if is_gps {
                let eb = tensors
                    .get(&format!("{p}.edge_bias"))
                    .ok_or_else(|| format!("missing {p}.edge_bias"))?;
                if eb.dims.len() != 2 || eb.dims[1] != num_relations || eb.dims[0] == 0 {
                    return Err(format!(
                        "unexpected {p}.edge_bias dims {:?}, expected [num_heads, {num_relations}]",
                        eb.dims
                    ));
                }
                let num_heads = eb.dims[0];
                if h % num_heads != 0 {
                    return Err(format!(
                        "hidden_dim={h} not divisible by num_heads={num_heads} in {p}"
                    ));
                }
                detected_heads = num_heads;
                layers.push(GnnLayerWeights::Gps(GpsLayerWeights {
                    msg_proj,
                    gate_proj,
                    norm_local: LayerNormWeights::from_tensors(
                        &tensors,
                        &format!("{p}.norm_local"),
                        h,
                    )?,
                    q_proj: LinearWeights::from_tensors(
                        &tensors,
                        &format!("{p}.q_proj.weight"),
                        &format!("{p}.q_proj.bias"),
                        h,
                        h,
                    )?,
                    k_proj: LinearWeights::from_tensors(
                        &tensors,
                        &format!("{p}.k_proj.weight"),
                        &format!("{p}.k_proj.bias"),
                        h,
                        h,
                    )?,
                    v_proj: LinearWeights::from_tensors(
                        &tensors,
                        &format!("{p}.v_proj.weight"),
                        &format!("{p}.v_proj.bias"),
                        h,
                        h,
                    )?,
                    edge_bias: eb.data.clone(),
                    num_heads,
                    head_dim: h / num_heads,
                    attn_out_proj: LinearWeights::from_tensors(
                        &tensors,
                        &format!("{p}.attn_out_proj.weight"),
                        &format!("{p}.attn_out_proj.bias"),
                        h,
                        h,
                    )?,
                    norm_attn: LayerNormWeights::from_tensors(
                        &tensors,
                        &format!("{p}.norm_attn"),
                        h,
                    )?,
                    ffn1,
                    ffn2,
                    norm_ffn: LayerNormWeights::from_tensors(
                        &tensors,
                        &format!("{p}.norm_ffn"),
                        h,
                    )?,
                }));
            } else {
                layers.push(GnnLayerWeights::Mpnn(MpnnLayerWeights {
                    msg_proj,
                    gate_proj,
                    norm1: LayerNormWeights::from_tensors(&tensors, &format!("{p}.norm1"), h)?,
                    ffn1,
                    ffn2,
                    norm2: LayerNormWeights::from_tensors(&tensors, &format!("{p}.norm2"), h)?,
                }));
            }
            idx += 1;
        }
        if layers.is_empty() {
            return Err("ONNX model contains 0 GNN layers".to_string());
        }

        let role_fc1 = LinearWeights::from_tensors(
            &tensors,
            "role_fc1.weight",
            "role_fc1.bias",
            h,
            h + NODE_FEAT_DIM,
        )?;
        let role_norm = LayerNormWeights::from_tensors(&tensors, "role_norm", h)?;
        let role_fc2 =
            LinearWeights::from_tensors(&tensors, "role_fc2.weight", "role_fc2.bias", NUM_ROLES, h)?;

        let own_fc1_w = tensors
            .get("own_fc1.weight")
            .ok_or_else(|| "missing own_fc1.weight".to_string())?;
        if own_fc1_w.dims.len() != 2 {
            return Err(format!("unexpected own_fc1.weight dims {:?}", own_fc1_w.dims));
        }
        let own_in = if own_fc1_w.dims[0] == h {
            own_fc1_w.dims[1]
        } else if own_fc1_w.dims[1] == h {
            own_fc1_w.dims[0]
        } else {
            return Err(format!(
                "own_fc1.weight dims {:?} incompatible with H={h}",
                own_fc1_w.dims
            ));
        };
        if own_in <= h * 5 {
            return Err(format!(
                "cannot infer pair_feat_dim from own_fc1 in_dim={own_in} with H={h}"
            ));
        }
        let pair_feat_dim = own_in - h * 5;

        let own_fc1 = LinearWeights::from_tensors(
            &tensors,
            "own_fc1.weight",
            "own_fc1.bias",
            h,
            h * 5 + pair_feat_dim,
        )?;
        let own_norm = LayerNormWeights::from_tensors(&tensors, "own_norm", h)?;
        let own_fc2_w = tensors
            .get("own_fc2.weight")
            .ok_or_else(|| "missing own_fc2.weight".to_string())?;
        let own_mid = if own_fc2_w.dims.len() == 2 && own_fc2_w.dims[1] == h {
            own_fc2_w.dims[0]
        } else if own_fc2_w.dims.len() == 2 && own_fc2_w.dims[0] == h {
            own_fc2_w.dims[1]
        } else {
            return Err(format!("unexpected own_fc2.weight dims {:?}", own_fc2_w.dims));
        };
        let own_fc2 =
            LinearWeights::from_tensors(&tensors, "own_fc2.weight", "own_fc2.bias", own_mid, h)?;
        let own_fc3 =
            LinearWeights::from_tensors(&tensors, "own_fc3.weight", "own_fc3.bias", 1, own_mid)?;

        // Resolve graph_fc1 weight: either explicit `graph_fc1.weight` ([64, 2*H]) or
        // PyTorch-exported fused `MatMul` initializer feeding `Add(..., graph_fc1.bias)`.
        let graph_w_key = resolve_graph_fc1_weight_key(&tensors, &nodes, h)?;
        let graph_fc1 = LinearWeights::from_tensors(
            &tensors,
            &graph_w_key,
            "graph_fc1.bias",
            GRAPH_EMB_DIM,
            h * 2,
        )?;

        let prior_head = if let Some(pw) = tensors.get("prior_fc2.weight") {
            let prior_dim = if pw.dims.len() == 2 && pw.dims[1] == h {
                pw.dims[0]
            } else if pw.dims.len() == 2 && pw.dims[0] == h {
                pw.dims[1]
            } else {
                return Err(format!("unexpected prior_fc2.weight dims {:?}", pw.dims));
            };
            if prior_dim < 6 {
                return Err(format!(
                    "prior_fc2 out_dim={prior_dim} < 6 (expected at least 6 placement prior channels)"
                ));
            }
            Some(PriorHeadWeights {
                prior_dim,
                prior_fc1: LinearWeights::from_tensors(
                    &tensors,
                    "prior_fc1.weight",
                    "prior_fc1.bias",
                    h,
                    h + NODE_FEAT_DIM,
                )?,
                prior_norm: LayerNormWeights::from_tensors(&tensors, "prior_norm", h)?,
                prior_fc2: LinearWeights::from_tensors(
                    &tensors,
                    "prior_fc2.weight",
                    "prior_fc2.bias",
                    prior_dim,
                    h,
                )?,
            })
        } else {
            None
        };

        let arch = if is_gps {
            if num_relations >= 5 {
                "gps_v2_1"
            } else {
                "gps_v2"
            }
        } else {
            "mpnn_v1"
        };

        Ok(Self {
            arch,
            hidden_dim: h,
            num_relations,
            num_heads: detected_heads,
            pair_feat_dim,
            input_proj,
            input_norm,
            layers,
            role_fc1,
            role_norm,
            role_fc2,
            own_fc1,
            own_norm,
            own_fc2,
            own_fc3,
            graph_fc1,
            prior_head,
        })
    }
}

fn resolve_graph_fc1_weight_key(
    tensors: &HashMap<String, RawTensor>,
    nodes: &[RawNode],
    h: usize,
) -> Result<String, String> {
    if tensors.contains_key("graph_fc1.weight") {
        return Ok("graph_fc1.weight".to_string());
    }
    // Trace the Add node consuming `graph_fc1.bias` back to its MatMul weight input.
    for node in nodes {
        if node.op_type == "Add" && node.inputs.iter().any(|s| s == "graph_fc1.bias") {
            for inp in &node.inputs {
                if inp == "graph_fc1.bias" {
                    continue;
                }
                if let Some(mm) = nodes
                    .iter()
                    .find(|n| n.op_type == "MatMul" && n.outputs.iter().any(|o| o == inp))
                {
                    for mm_in in &mm.inputs {
                        if tensors.contains_key(mm_in) {
                            return Ok(mm_in.clone());
                        }
                    }
                }
            }
        }
    }
    // Fallback: unique [2*H, 64] or [64, 2*H] tensor
    let matches: Vec<&String> = tensors
        .iter()
        .filter(|(_, t)| t.dims == [h * 2, GRAPH_EMB_DIM] || t.dims == [GRAPH_EMB_DIM, h * 2])
        .map(|(k, _)| k)
        .collect();
    if matches.len() == 1 {
        return Ok(matches[0].clone());
    }
    Err("could not locate graph_fc1 weight initializer in ONNX graph".to_string())
}

// ---------------------------------------------------------------------------
// Template Index Loader & Hybrid Cosine Retriever
// ---------------------------------------------------------------------------

struct TemplateIndex {
    count: usize,
    emb_dim: usize,
    role_dim: usize,
    embeddings: Vec<f32>,
    role_hists: Vec<f32>,
    raw_lines: Vec<String>,
}

impl TemplateIndex {
    fn load(bin_path: &Path, jsonl_path: &Path) -> Result<Self, String> {
        let bytes = fs::read(bin_path)
            .map_err(|e| format!("failed to read template index {}: {e}", bin_path.display()))?;
        if bytes.len() < 20 || &bytes[0..4] != b"PGIX" {
            return Err(format!("invalid template index header: {}", bin_path.display()));
        }
        let read_u32 = |off: usize| -> u32 {
            u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
        };
        let version = read_u32(4);
        if version != 1 {
            return Err(format!("unsupported template index version: {version}"));
        }
        let count = read_u32(8) as usize;
        let emb_dim = read_u32(12) as usize;
        let role_dim = read_u32(16) as usize;
        if emb_dim != GRAPH_EMB_DIM || role_dim != NUM_ROLES {
            return Err(format!(
                "template index dims mismatch: got ({emb_dim}, {role_dim}), expected ({GRAPH_EMB_DIM}, {NUM_ROLES})"
            ));
        }

        let emb_floats = count
            .checked_mul(emb_dim)
            .ok_or_else(|| "template index emb size overflow".to_string())?;
        let hist_floats = count
            .checked_mul(role_dim)
            .ok_or_else(|| "template index hist size overflow".to_string())?;
        let expected_bytes = 20 + (emb_floats + hist_floats) * 4;
        if bytes.len() != expected_bytes {
            return Err(format!(
                "template index size mismatch: got {} bytes, expected {expected_bytes}",
                bytes.len()
            ));
        }

        let mut embeddings = Vec::with_capacity(emb_floats);
        let mut cursor = 20usize;
        for _ in 0..emb_floats {
            embeddings.push(f32::from_le_bytes([
                bytes[cursor],
                bytes[cursor + 1],
                bytes[cursor + 2],
                bytes[cursor + 3],
            ]));
            cursor += 4;
        }
        let mut role_hists = Vec::with_capacity(hist_floats);
        for _ in 0..hist_floats {
            role_hists.push(f32::from_le_bytes([
                bytes[cursor],
                bytes[cursor + 1],
                bytes[cursor + 2],
                bytes[cursor + 3],
            ]));
            cursor += 4;
        }

        let jsonl_text = fs::read_to_string(jsonl_path)
            .map_err(|e| format!("failed to read templates jsonl {}: {e}", jsonl_path.display()))?;
        let raw_lines: Vec<String> = jsonl_text
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .map(|l| l.to_string())
            .collect();
        if raw_lines.len() != count {
            return Err(format!(
                "templates.jsonl line count ({}) != template_index.bin count ({count})",
                raw_lines.len()
            ));
        }

        Ok(Self {
            count,
            emb_dim,
            role_dim,
            embeddings,
            role_hists,
            raw_lines,
        })
    }

    fn query(
        &self,
        query_emb: &[f32; GRAPH_EMB_DIM],
        query_role_hist: &[f32; NUM_ROLES],
        top_k: usize,
    ) -> Vec<TemplateMatch> {
        if self.count == 0 || top_k == 0 {
            return Vec::new();
        }
        let emb_norm = query_emb.iter().map(|x| x * x).sum::<f32>().sqrt() + 1e-8;
        let hist_norm = query_role_hist.iter().map(|x| x * x).sum::<f32>().sqrt() + 1e-8;

        let mut q_e = [0.0f32; GRAPH_EMB_DIM];
        for i in 0..GRAPH_EMB_DIM {
            q_e[i] = query_emb[i] / emb_norm;
        }
        let mut q_h = [0.0f32; NUM_ROLES];
        for i in 0..NUM_ROLES {
            q_h[i] = query_role_hist[i] / hist_norm;
        }

        let mut scored: Vec<(usize, f32, f32, f32)> = Vec::with_capacity(self.count);
        for idx in 0..self.count {
            let e_off = idx * self.emb_dim;
            let h_off = idx * self.role_dim;
            let mut sim_e = 0.0f32;
            for d in 0..self.emb_dim {
                sim_e += self.embeddings[e_off + d] * q_e[d];
            }
            let mut sim_h = 0.0f32;
            for d in 0..self.role_dim {
                sim_h += self.role_hists[h_off + d] * q_h[d];
            }
            let score = 0.65 * sim_e + 0.35 * sim_h;
            scored.push((idx, score, sim_e, sim_h));
        }

        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
            .into_iter()
            .take(top_k)
            .enumerate()
            .map(|(rank_idx, (tpl_idx, score, emb_cos, hist_cos))| TemplateMatch {
                rank: rank_idx + 1,
                score,
                emb_cos,
                hist_cos,
                raw_json_line: self.raw_lines[tpl_idx].clone(),
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Public SubcircuitGnnEngine
// ---------------------------------------------------------------------------

pub struct SubcircuitGnnEngine {
    onnx_path: PathBuf,
    templates_jsonl_path: Option<PathBuf>,
    template_index_path: Option<PathBuf>,
    weights: GnnWeights,
    templates: Option<TemplateIndex>,
}

impl SubcircuitGnnEngine {
    pub fn load(
        onnx_path: &Path,
        templates_jsonl_path: Option<&Path>,
        template_index_path: Option<&Path>,
    ) -> Result<Self, String> {
        let weights = GnnWeights::from_onnx(onnx_path)?;
        let templates = match (template_index_path, templates_jsonl_path) {
            (Some(bin_p), Some(jsonl_p)) if bin_p.exists() && jsonl_p.exists() => {
                Some(TemplateIndex::load(bin_p, jsonl_p)?)
            }
            _ => None,
        };
        Ok(Self {
            onnx_path: onnx_path.to_path_buf(),
            templates_jsonl_path: templates_jsonl_path.map(|p| p.to_path_buf()),
            template_index_path: template_index_path.map(|p| p.to_path_buf()),
            weights,
            templates,
        })
    }

    pub fn matches_paths(
        &self,
        onnx_path: &Path,
        templates_jsonl_path: Option<&Path>,
        template_index_path: Option<&Path>,
    ) -> bool {
        self.onnx_path == onnx_path
            && self.templates_jsonl_path.as_deref() == templates_jsonl_path
            && self.template_index_path.as_deref() == template_index_path
    }

    pub fn model_info(&self) -> GnnModelInfo {
        GnnModelInfo {
            arch: self.weights.arch,
            hidden_dim: self.weights.hidden_dim,
            num_layers: self.weights.layers.len(),
            num_relations: self.weights.num_relations,
            num_heads: self.weights.num_heads,
            pair_feat_dim: self.weights.pair_feat_dim,
            prior_dim: self
                .weights
                .prior_head
                .as_ref()
                .map(|p| p.prior_dim)
                .unwrap_or(0),
            template_count: self.templates.as_ref().map(|t| t.count).unwrap_or(0),
        }
    }

    pub fn infer(&self, req: &GnnInferRequest) -> Result<GnnInferResult, String> {
        let t0 = Instant::now();
        let n = req.node_feats.len();
        if n == 0 {
            return Err("GNN inference requires at least 1 node".to_string());
        }
        let h_dim = self.weights.hidden_dim;
        let num_rel = self.weights.num_relations;

        // Flatten node_feats [N, 32]
        let mut node_flat = Vec::with_capacity(n * NODE_FEAT_DIM);
        for row in &req.node_feats {
            node_flat.extend_from_slice(row);
        }

        // Build row-normalized sparse adjacency per relation (mathematically identical to dense A[R,N,N] @ h)
        let mut raw_adj = vec![vec![Vec::<usize>::new(); n]; num_rel];
        for &(rel, u, v) in &req.edges {
            if rel < num_rel && u < n && v < n {
                let row = &mut raw_adj[rel][u];
                if !row.contains(&v) {
                    row.push(v);
                }
            }
        }

        // 1. Input projection + norm + SiLU
        let mut h = self.weights.input_proj.apply_batch(&node_flat, n);
        self.weights.input_norm.apply_inplace(&mut h, n);
        silu_inplace(&mut h);

        // 2. L layers of MPNN (v1) or GraphGPS (v2 / v2.1)
        let stride = h_dim * (num_rel + 1);
        let mut cat_msg = vec![0.0f32; n * stride];
        let mut gate_in = vec![0.0f32; n * h_dim * 2];
        let mut attn_scores = if self.weights.num_heads > 0 {
            vec![0.0f32; n]
        } else {
            Vec::new()
        };
        let mut ctx_buf = if self.weights.num_heads > 0 {
            vec![0.0f32; n * h_dim]
        } else {
            Vec::new()
        };

        for layer in &self.weights.layers {
            // cat_msg[u] = [h[u], (A_0 @ h)[u], ..., (A_{R-1} @ h)[u]]
            for u in 0..n {
                let base = u * stride;
                cat_msg[base..base + h_dim].copy_from_slice(&h[u * h_dim..(u + 1) * h_dim]);
                for rel in 0..num_rel {
                    let dst = &mut cat_msg[base + (rel + 1) * h_dim..base + (rel + 2) * h_dim];
                    dst.fill(0.0);
                    let nbrs = &raw_adj[rel][u];
                    if !nbrs.is_empty() {
                        let inv_deg = 1.0 / (nbrs.len() as f32);
                        for &v in nbrs {
                            let src = &h[v * h_dim..(v + 1) * h_dim];
                            for d in 0..h_dim {
                                dst[d] += src[d];
                            }
                        }
                        if nbrs.len() > 1 {
                            for d in 0..h_dim {
                                dst[d] *= inv_deg;
                            }
                        }
                    }
                }
            }

            match layer {
                GnnLayerWeights::Mpnn(mpnn) => {
                    let mut msg = mpnn.msg_proj.apply_batch(&cat_msg, n);
                    silu_inplace(&mut msg);

                    for u in 0..n {
                        let gbase = u * h_dim * 2;
                        gate_in[gbase..gbase + h_dim]
                            .copy_from_slice(&h[u * h_dim..(u + 1) * h_dim]);
                        gate_in[gbase + h_dim..gbase + h_dim * 2]
                            .copy_from_slice(&msg[u * h_dim..(u + 1) * h_dim]);
                    }
                    let gate = mpnn.gate_proj.apply_batch(&gate_in, n);
                    for i in 0..h.len() {
                        h[i] += sigmoid_raw(gate[i]) * msg[i];
                    }
                    mpnn.norm1.apply_inplace(&mut h, n);

                    let mut ffn_h = mpnn.ffn1.apply_batch(&h, n);
                    silu_inplace(&mut ffn_h);
                    let ffn_out = mpnn.ffn2.apply_batch(&ffn_h, n);
                    for i in 0..h.len() {
                        h[i] += ffn_out[i];
                    }
                    mpnn.norm2.apply_inplace(&mut h, n);
                }
                GnnLayerWeights::Gps(gps) => {
                    // Branch A: Local R-relation gated MPNN (keeps `h` intact for Branch B)
                    let mut msg = gps.msg_proj.apply_batch(&cat_msg, n);
                    silu_inplace(&mut msg);
                    for u in 0..n {
                        let gbase = u * h_dim * 2;
                        gate_in[gbase..gbase + h_dim]
                            .copy_from_slice(&h[u * h_dim..(u + 1) * h_dim]);
                        gate_in[gbase + h_dim..gbase + h_dim * 2]
                            .copy_from_slice(&msg[u * h_dim..(u + 1) * h_dim]);
                    }
                    let gate = gps.gate_proj.apply_batch(&gate_in, n);
                    let mut h_loc = h.clone();
                    for i in 0..h_loc.len() {
                        h_loc[i] += sigmoid_raw(gate[i]) * msg[i];
                    }
                    gps.norm_local.apply_inplace(&mut h_loc, n);

                    // Branch B: Global Edge-Biased Multi-Head Self-Attention on original `h`
                    let q = gps.q_proj.apply_batch(&h, n);
                    let k = gps.k_proj.apply_batch(&h, n);
                    let v = gps.v_proj.apply_batch(&h, n);

                    let num_heads = gps.num_heads;
                    let hd = gps.head_dim;
                    let scale = 1.0 / (hd as f32).sqrt();
                    ctx_buf.fill(0.0);

                    for head in 0..num_heads {
                        let h_off = head * hd;
                        let eb_off = head * num_rel;
                        for i in 0..n {
                            let qi = &q[i * h_dim + h_off..i * h_dim + h_off + hd];
                            for j in 0..n {
                                let kj = &k[j * h_dim + h_off..j * h_dim + h_off + hd];
                                let mut dot = 0.0f32;
                                for d in 0..hd {
                                    dot += qi[d] * kj[d];
                                }
                                attn_scores[j] = dot * scale;
                            }
                            // Add exact sparse row-normalized structural edge bias
                            for rel in 0..num_rel {
                                let nbrs = &raw_adj[rel][i];
                                if !nbrs.is_empty() {
                                    let w = gps.edge_bias[eb_off + rel] / (nbrs.len() as f32);
                                    for &j in nbrs {
                                        attn_scores[j] += w;
                                    }
                                }
                            }
                            // Numerically stable row softmax
                            let mut max_s = f32::NEG_INFINITY;
                            for &s in &attn_scores {
                                if s > max_s {
                                    max_s = s;
                                }
                            }
                            let mut sum_e = 0.0f32;
                            for s in &mut attn_scores {
                                let e = (*s - max_s).exp();
                                *s = e;
                                sum_e += e;
                            }
                            let inv_sum = if sum_e > 0.0 { 1.0 / sum_e } else { 0.0 };
                            let dst = &mut ctx_buf[i * h_dim + h_off..i * h_dim + h_off + hd];
                            for j in 0..n {
                                let p = attn_scores[j] * inv_sum;
                                let vj = &v[j * h_dim + h_off..j * h_dim + h_off + hd];
                                for d in 0..hd {
                                    dst[d] += p * vj[d];
                                }
                            }
                        }
                    }

                    let mut h_glob = gps.attn_out_proj.apply_batch(&ctx_buf, n);
                    for i in 0..h_glob.len() {
                        h_glob[i] += h[i];
                    }
                    gps.norm_attn.apply_inplace(&mut h_glob, n);

                    // Balanced GraphGPS fusion + FFN
                    for i in 0..h.len() {
                        h[i] = 0.5 * (h_loc[i] + h_glob[i]);
                    }
                    let mut ffn_h = gps.ffn1.apply_batch(&h, n);
                    silu_inplace(&mut ffn_h);
                    let ffn_out = gps.ffn2.apply_batch(&ffn_h, n);
                    for i in 0..h.len() {
                        h[i] += ffn_out[i];
                    }
                    gps.norm_ffn.apply_inplace(&mut h, n);
                }
            }
        }

        // 3. Head 1: Role logits [N, 10]
        let mut r_in = vec![0.0f32; n * (h_dim + NODE_FEAT_DIM)];
        for u in 0..n {
            let rbase = u * (h_dim + NODE_FEAT_DIM);
            r_in[rbase..rbase + h_dim].copy_from_slice(&h[u * h_dim..(u + 1) * h_dim]);
            r_in[rbase + h_dim..rbase + h_dim + NODE_FEAT_DIM]
                .copy_from_slice(&req.node_feats[u]);
        }
        let mut r_h = self.weights.role_fc1.apply_batch(&r_in, n);
        self.weights.role_norm.apply_inplace(&mut r_h, n);
        silu_inplace(&mut r_h);
        let r_logits_flat = self.weights.role_fc2.apply_batch(&r_h, n);

        let mut role_logits = Vec::with_capacity(n);
        let mut role_probs = Vec::with_capacity(n);
        let mut role_argmax = Vec::with_capacity(n);
        let mut passive_role_hist = [0.0f32; NUM_ROLES];

        for i in 0..n {
            let mut logits = [0.0f32; NUM_ROLES];
            logits.copy_from_slice(&r_logits_flat[i * NUM_ROLES..(i + 1) * NUM_ROLES]);
            let (probs, best_idx) = softmax_10(&logits);

            let nf = &req.node_feats[i];
            let is_passive = nf[9] < 0.5 && nf[1..=6].iter().any(|&v| v > 0.5);
            if is_passive {
                passive_role_hist[best_idx] += 1.0;
            }
            role_logits.push(logits);
            role_probs.push(probs);
            role_argmax.push(best_idx);
        }

        // 4. Head 2: Ownership logits [M]
        let m = req.pairs.len();
        let pair_dim = self.weights.pair_feat_dim;
        let mut ownership_logits = Vec::with_capacity(m);
        let mut ownership_probs = Vec::with_capacity(m);
        if m > 0 {
            let own_in_dim = h_dim * 5 + pair_dim;
            let mut own_in = vec![0.0f32; m * own_in_dim];
            for (k, p) in req.pairs.iter().enumerate() {
                if p.passive_idx < 0
                    || (p.passive_idx as usize) >= n
                    || p.ic_idx < 0
                    || (p.ic_idx as usize) >= n
                    || p.net_idx < 0
                    || (p.net_idx as usize) >= n
                {
                    return Err(format!(
                        "pair_indices out of bounds for N={n}: ({}, {}, {})",
                        p.passive_idx, p.ic_idx, p.net_idx
                    ));
                }
                let hp = &h[(p.passive_idx as usize) * h_dim..(p.passive_idx as usize + 1) * h_dim];
                let hic = &h[(p.ic_idx as usize) * h_dim..(p.ic_idx as usize + 1) * h_dim];
                let hnet = &h[(p.net_idx as usize) * h_dim..(p.net_idx as usize + 1) * h_dim];
                let base = k * own_in_dim;
                own_in[base..base + h_dim].copy_from_slice(hp);
                own_in[base + h_dim..base + h_dim * 2].copy_from_slice(hic);
                own_in[base + h_dim * 2..base + h_dim * 3].copy_from_slice(hnet);
                for d in 0..h_dim {
                    own_in[base + h_dim * 3 + d] = hp[d] * hic[d];
                    own_in[base + h_dim * 4 + d] = hp[d] * hnet[d];
                }
                let copy_len = p.feats.len().min(pair_dim);
                own_in[base + h_dim * 5..base + h_dim * 5 + copy_len]
                    .copy_from_slice(&p.feats[..copy_len]);
            }
            let mut o_h = self.weights.own_fc1.apply_batch(&own_in, m);
            self.weights.own_norm.apply_inplace(&mut o_h, m);
            silu_inplace(&mut o_h);
            let mut o_h2 = self.weights.own_fc2.apply_batch(&o_h, m);
            silu_inplace(&mut o_h2);
            let o_out = self.weights.own_fc3.apply_batch(&o_h2, m);
            for &logit in &o_out {
                ownership_logits.push(logit);
                ownership_probs.push(sigmoid_clamped(logit));
            }
        }

        // 5. Head 3: L2-normalized graph embedding [64] (anchor h[0] + global mean pool)
        let mut g_in = vec![0.0f32; h_dim * 2];
        g_in[0..h_dim].copy_from_slice(&h[0..h_dim]);
        let inv_n = 1.0 / (n as f32);
        for u in 0..n {
            let src = &h[u * h_dim..(u + 1) * h_dim];
            for d in 0..h_dim {
                g_in[h_dim + d] += src[d];
            }
        }
        for d in 0..h_dim {
            g_in[h_dim + d] *= inv_n;
        }
        let mut g_raw = [0.0f32; GRAPH_EMB_DIM];
        self.weights.graph_fc1.apply_row(&g_in, &mut g_raw);
        let g_norm = (g_raw.iter().map(|x| x * x).sum::<f32>() + 1e-8).sqrt();
        let mut graph_embedding = [0.0f32; GRAPH_EMB_DIM];
        for i in 0..GRAPH_EMB_DIM {
            graph_embedding[i] = g_raw[i] / g_norm;
        }

        // 6. Head 4 (Optional v2 / v2.1): Physical placement prior [N, prior_dim]
        let mut placement_priors = Vec::new();
        if let Some(phead) = &self.weights.prior_head {
            let pdim = phead.prior_dim;
            let mut p_h = phead.prior_fc1.apply_batch(&r_in, n);
            phead.prior_norm.apply_inplace(&mut p_h, n);
            silu_inplace(&mut p_h);
            let p_raw_flat = phead.prior_fc2.apply_batch(&p_h, n);
            placement_priors.reserve(n);
            for i in 0..n {
                let slice = &p_raw_flat[i * pdim..(i + 1) * pdim];
                let pred_dist_mm = slice[0].clamp(0.0, 5.0).exp() - 1.0;
                let (orient_probs, orient_argmax) = softmax_3([slice[1], slice[2], slice[3]]);
                let chain_rank_norm = sigmoid_clamped(slice[4]);
                let same_layer_prob = sigmoid_clamped(slice[5]);
                placement_priors.push(NodePlacementPrior {
                    raw: slice.to_vec(),
                    pred_dist_mm,
                    orient_argmax,
                    orient_probs,
                    chain_rank_norm,
                    same_layer_prob,
                });
            }
        }

        let templates = match &self.templates {
            Some(index) => index.query(&graph_embedding, &passive_role_hist, req.top_k),
            None => Vec::new(),
        };

        Ok(GnnInferResult {
            role_logits,
            role_probs,
            role_argmax,
            ownership_logits,
            ownership_probs,
            graph_embedding,
            placement_priors,
            templates,
            model_info: self.model_info(),
            elapsed_us: t0.elapsed().as_micros() as u64,
        })
    }
}

#[inline]
fn sigmoid_raw(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

#[inline]
fn sigmoid_clamped(x: f32) -> f32 {
    let clamped = x.clamp(-30.0, 30.0);
    1.0 / (1.0 + (-clamped).exp())
}

#[inline]
fn silu_inplace(buf: &mut [f32]) {
    for x in buf.iter_mut() {
        *x = *x * sigmoid_raw(*x);
    }
}

#[inline]
fn softmax_10(logits: &[f32; NUM_ROLES]) -> ([f32; NUM_ROLES], usize) {
    let mut max_v = f32::NEG_INFINITY;
    let mut best_idx = 0usize;
    for (i, &v) in logits.iter().enumerate() {
        if v > max_v {
            max_v = v;
            best_idx = i;
        }
    }
    let mut probs = [0.0f32; NUM_ROLES];
    let mut sum = 0.0f32;
    for i in 0..NUM_ROLES {
        let e = (logits[i] - max_v).exp();
        probs[i] = e;
        sum += e;
    }
    if sum > 0.0 {
        let inv = 1.0 / sum;
        for p in &mut probs {
            *p *= inv;
        }
    }
    (probs, best_idx)
}

#[inline]
fn softmax_3(logits: [f32; 3]) -> ([f32; 3], usize) {
    let mut max_v = f32::NEG_INFINITY;
    let mut best_idx = 0usize;
    for (i, &v) in logits.iter().enumerate() {
        if v > max_v {
            max_v = v;
            best_idx = i;
        }
    }
    let mut probs = [0.0f32; 3];
    let mut sum = 0.0f32;
    for i in 0..3 {
        let e = (logits[i] - max_v).exp();
        probs[i] = e;
        sum += e;
    }
    if sum > 0.0 {
        let inv = 1.0 / sum;
        for p in &mut probs {
            *p *= inv;
        }
    }
    (probs, best_idx)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo_models_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("agent-assets")
            .join("models")
            .join("pcb-gnn")
    }

    #[test]
    fn loads_onnx_and_template_index_and_runs_dynamic_shapes() {
        let dir = repo_models_dir();
        let onnx_p = dir.join("subcircuit_gnn.onnx");
        let tpl_p = dir.join("templates.jsonl");
        let idx_p = dir.join("template_index.bin");
        assert!(onnx_p.exists(), "missing {}", onnx_p.display());
        assert!(tpl_p.exists(), "missing {}", tpl_p.display());
        assert!(idx_p.exists(), "missing {}", idx_p.display());

        let engine = SubcircuitGnnEngine::load(&onnx_p, Some(&tpl_p), Some(&idx_p))
            .expect("SubcircuitGnnEngine::load should succeed");

        for &(n, m) in &[(6usize, 2usize), (15usize, 0usize), (11usize, 5usize)] {
            let mut nodes = vec![[0.0f32; NODE_FEAT_DIM]; n];
            nodes[0][0] = 1.0; // IC
            nodes[0][10] = 1.0;
            nodes[1][2] = 1.0; // C
            nodes[1][15] = 1.0;
            nodes[1][16] = 1.0;
            nodes[1][17] = 0.666;
            nodes[2][9] = 1.0; // NET (power)
            nodes[2][24] = 1.0;
            nodes[3][9] = 1.0; // NET (gnd)
            nodes[3][25] = 1.0;

            let edges = vec![
                (1, 0, 2),
                (1, 2, 0),
                (1, 1, 2),
                (1, 2, 1),
                (2, 1, 3),
                (2, 3, 1),
            ];
            let mut pairs = Vec::with_capacity(m);
            for k in 0..m {
                pairs.push(GnnPairInput {
                    passive_idx: 1,
                    ic_idx: 0,
                    net_idx: 2,
                    feats: vec![
                        1.0,
                        (k as f32 + 1.0).ln(),
                        1.0,
                        1.0,
                        1.0,
                        1.0,
                        1.0,
                        1.0,
                        0.5,
                        1.0,
                        0.0,
                        0.3,
                        -1.0,
                        1.0,
                        1.0,
                        1.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                    ],
                });
            }

            let out = engine
                .infer(&GnnInferRequest {
                    node_feats: nodes,
                    edges,
                    pairs,
                    top_k: 3,
                })
                .expect("infer should succeed");
            assert_eq!(out.role_logits.len(), n);
            assert_eq!(out.ownership_logits.len(), m);
            assert_eq!(out.templates.len(), 3);
            let emb_norm: f32 = out.graph_embedding.iter().map(|x| x * x).sum::<f32>().sqrt();
            assert!((emb_norm - 1.0).abs() < 1e-4, "emb_norm={emb_norm}");
            assert!(out.templates[0].score >= out.templates[1].score);
            if out.model_info.prior_dim > 0 {
                assert_eq!(out.placement_priors.len(), n);
                assert!(out.placement_priors[1].pred_dist_mm.is_finite());
            }
        }
    }
}
