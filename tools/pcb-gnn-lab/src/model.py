"""Lightweight Dense Multi-Relational GNN (ONNX opset 17 & pure-Rust tract-onnx compatible).

Zero custom ops (NO PyG / scatter / segment_csr / LayerNormalization op).
All layers use exclusively standard dense tensor ops:
MatMul, Gemm, Add, Sub, Mul, Div, Sqrt, ReduceMean, Sigmoid, Concat, Gather, Squeeze.

Inputs (single local IC-centric subgraph, dynamic N nodes & M candidate pairs):
  - node_feats   : float32[N, 32]
  - adj          : float32[4, N, N]
  - pair_indices : int64[M, 3]   -> (passive_idx, ic_idx, shared_net_idx)
  - pair_feats   : float32[M, 16]

Outputs:
  - role_logits      : float32[N, 10]  (10-class role logits)
  - ownership_logits : float32[M]      (candidate (passive, ic, pin) ownership score)
  - graph_embedding  : float32[64]     (L2-normalized subgraph embedding for template retrieval)
"""

from __future__ import annotations

import torch
import torch.nn as nn

from .schema import GRAPH_EMB_DIM, NODE_FEAT_DIM, NUM_RELATIONS, NUM_ROLES, PAIR_FEAT_DIM


class ManualLayerNorm(nn.Module):
    """Explicit LayerNorm using only ReduceMean/Sub/Mul/Add/Sqrt/Div for universal tract-onnx compatibility."""

    def __init__(self, dim: int, eps: float = 1e-5) -> None:
        super().__init__()
        self.weight = nn.Parameter(torch.ones(dim))
        self.bias = nn.Parameter(torch.zeros(dim))
        self.eps = eps

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        mean = x.mean(dim=-1, keepdim=True)
        diff = x - mean
        var = (diff * diff).mean(dim=-1, keepdim=True)
        return (diff / torch.sqrt(var + self.eps)) * self.weight + self.bias


def silu_basic(x: torch.Tensor) -> torch.Tensor:
    """Explicit x * sigmoid(x) using only Mul + Sigmoid."""
    return x * torch.sigmoid(x)


class DenseRelMPNNLayer(nn.Module):
    """Single dense multi-relational gated message-passing + FFN block."""

    def __init__(self, hidden_dim: int, num_relations: int = NUM_RELATIONS, dropout: float = 0.1) -> None:
        super().__init__()
        self.num_relations = num_relations
        self.msg_proj = nn.Linear(hidden_dim * (num_relations + 1), hidden_dim)
        self.gate_proj = nn.Linear(hidden_dim * 2, hidden_dim)
        self.norm1 = ManualLayerNorm(hidden_dim)

        self.ffn1 = nn.Linear(hidden_dim, hidden_dim * 2)
        self.ffn2 = nn.Linear(hidden_dim * 2, hidden_dim)
        self.norm2 = ManualLayerNorm(hidden_dim)
        self.drop = nn.Dropout(dropout)

    def forward(self, h: torch.Tensor, adj: torch.Tensor) -> torch.Tensor:
        # h: [N, H], adj: [R, N, N]
        parts = [h]
        for r in range(self.num_relations):
            # Clean static index select -> Gather + MatMul in ONNX
            a_r = adj[r]
            parts.append(torch.matmul(a_r, h))
        cat_msg = torch.cat(parts, dim=-1)
        msg = silu_basic(self.msg_proj(cat_msg))
        gate = torch.sigmoid(self.gate_proj(torch.cat([h, msg], dim=-1)))
        h = self.norm1(h + self.drop(gate * msg))

        ffn_out = self.ffn2(self.drop(silu_basic(self.ffn1(h))))
        h = self.norm2(h + self.drop(ffn_out))
        return h


class SubcircuitGNN(nn.Module):
    """Dual-head lightweight dense GNN for role classification + passive-to-(IC,pin) ownership."""

    def __init__(
        self,
        in_dim: int = NODE_FEAT_DIM,
        hidden_dim: int = 112,
        num_layers: int = 4,
        num_relations: int = NUM_RELATIONS,
        pair_feat_dim: int = PAIR_FEAT_DIM,
        num_roles: int = NUM_ROLES,
        graph_emb_dim: int = GRAPH_EMB_DIM,
        dropout: float = 0.12,
    ) -> None:
        super().__init__()
        self.hidden_dim = hidden_dim
        self.num_layers = num_layers

        self.input_proj = nn.Linear(in_dim, hidden_dim)
        self.input_norm = ManualLayerNorm(hidden_dim)
        self.layers = nn.ModuleList(
            [DenseRelMPNNLayer(hidden_dim, num_relations=num_relations, dropout=dropout) for _ in range(num_layers)]
        )

        # Head 1: 10-class node role classifier (with skip connection from raw node features)
        self.role_fc1 = nn.Linear(hidden_dim + in_dim, hidden_dim)
        self.role_norm = ManualLayerNorm(hidden_dim)
        self.role_drop = nn.Dropout(dropout)
        self.role_fc2 = nn.Linear(hidden_dim, num_roles)

        # Head 2: (passive, ic, pin) ownership scoring head
        own_in_dim = hidden_dim * 5 + pair_feat_dim
        self.own_fc1 = nn.Linear(own_in_dim, hidden_dim)
        self.own_norm = ManualLayerNorm(hidden_dim)
        self.own_drop = nn.Dropout(dropout)
        self.own_fc2 = nn.Linear(hidden_dim, hidden_dim // 2)
        self.own_fc3 = nn.Linear(hidden_dim // 2, 1)

        # Head 3: Compact L2-normalized local subgraph embedding (for template vector retrieval)
        self.graph_fc1 = nn.Linear(hidden_dim * 2, graph_emb_dim)

    def forward(
        self,
        node_feats: torch.Tensor,
        adj: torch.Tensor,
        pair_indices: torch.Tensor,
        pair_feats: torch.Tensor,
    ):
        # Input encoding
        h = silu_basic(self.input_norm(self.input_proj(node_feats)))
        for layer in self.layers:
            h = layer(h, adj)

        # Head 1: Role logits [N, 10]
        r_in = torch.cat([h, node_feats], dim=-1)
        r_h = self.role_drop(silu_basic(self.role_norm(self.role_fc1(r_in))))
        role_logits = self.role_fc2(r_h)

        # Head 2: Ownership logits [M]
        p_idx = pair_indices[:, 0]
        ic_idx = pair_indices[:, 1]
        net_idx = pair_indices[:, 2]

        h_p = torch.index_select(h, 0, p_idx)
        h_ic = torch.index_select(h, 0, ic_idx)
        h_net = torch.index_select(h, 0, net_idx)

        own_in = torch.cat([h_p, h_ic, h_net, h_p * h_ic, h_p * h_net, pair_feats], dim=-1)
        o_h = self.own_drop(silu_basic(self.own_norm(self.own_fc1(own_in))))
        o_h = silu_basic(self.own_fc2(o_h))
        ownership_logits = self.own_fc3(o_h).squeeze(-1)

        # Head 3: Subgraph embedding [64] (anchor IC = index 0 + global mean pool)
        anchor_h = h[0]
        mean_h = h.mean(dim=0)
        g_raw = self.graph_fc1(torch.cat([anchor_h, mean_h], dim=-1))
        g_norm = torch.sqrt((g_raw * g_raw).sum(dim=-1, keepdim=True) + 1e-8)
        graph_embedding = g_raw / g_norm

        return role_logits, ownership_logits, graph_embedding


def count_parameters(model: nn.Module) -> int:
    return sum(p.numel() for p in model.parameters())
