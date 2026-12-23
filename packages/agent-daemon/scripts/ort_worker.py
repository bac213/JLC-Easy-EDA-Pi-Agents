#!/usr/bin/env python3
"""
Persistent single-session ONNX Runtime binary-frame IPC worker for `agent-daemon`.
Wire protocol (stdin/stdout binary):
  [u32 BE headerLen][header JSON UTF-8][u32 BE payloadLen][raw tensor payload bytes]
Supports CUDAExecutionProvider -> DmlExecutionProvider -> CPUExecutionProvider cascade.
"""

from __future__ import annotations  # keep `X | None` annotations importable on Python 3.8/3.9

import gc
import json
import os
import struct
import sys
from collections import OrderedDict
from typing import Any, Dict, List, Optional, Tuple

try:
    import numpy as np
except Exception as exc:  # pragma: no cover
    np = None
    _NP_ERR = str(exc)
else:
    _NP_ERR = None

try:
    import onnxruntime as ort
except Exception as exc:  # pragma: no cover
    ort = None
    _ORT_ERR = str(exc)
else:
    _ORT_ERR = None

# ---------------------------------------------------------------------------
# P1-A1: CUDA/cuDNN DLL preload (Windows needs the runtime DLLs resolvable BEFORE the CUDA EP is created,
# otherwise ORT silently falls back to CPU). `onnxruntime-gpu` ships `ort.preload_dlls()` which searches the
# compatible torch/lib, then `site-packages/nvidia/*/bin`. For older ORT builds we register those directories
# via `os.add_dll_directory`. Everything is wrapped in try/except so pure-CPU / DirectML environments are untouched.
# Set EDA_ORT_PRELOAD_DLLS=0 to disable.
# ---------------------------------------------------------------------------
PRELOAD_STATUS: Dict[str, Any] = {"attempted": False, "ok": None, "method": None, "error": None}


def _register_nvidia_dll_dirs() -> int:
    """Fallback: os.add_dll_directory() for every `site-packages/nvidia/**/bin` directory (Windows only)."""
    add = getattr(os, "add_dll_directory", None)
    if add is None:
        return 0
    added = 0
    seen = set()
    for base in list(sys.path):
        root = os.path.join(base, "nvidia") if base else ""
        if not root or root in seen or not os.path.isdir(root):
            continue
        seen.add(root)
        for dirpath, dirnames, filenames in os.walk(root):
            if os.path.basename(dirpath) in ("bin", "x86_64") and any(f.lower().endswith(".dll") for f in filenames):
                try:
                    add(dirpath)
                    added += 1
                except OSError:
                    pass
    return added


def preload_gpu_runtime_dlls() -> Dict[str, Any]:
    """Best-effort CUDA/cuDNN DLL preload; never raises. Only acts when the CUDA EP is compiled in."""
    if PRELOAD_STATUS["attempted"]:
        return PRELOAD_STATUS
    PRELOAD_STATUS["attempted"] = True
    try:
        if ort is None or os.environ.get("EDA_ORT_PRELOAD_DLLS", "1").strip() in ("0", "false", "off"):
            PRELOAD_STATUS["ok"] = False
            PRELOAD_STATUS["error"] = "disabled or onnxruntime missing"
            return PRELOAD_STATUS
        if "CUDAExecutionProvider" not in ort.get_available_providers():
            PRELOAD_STATUS["ok"] = False
            PRELOAD_STATUS["error"] = "CUDAExecutionProvider not compiled in"
            return PRELOAD_STATUS
        if sys.platform == "win32":
            _register_nvidia_dll_dirs()
        fn = getattr(ort, "preload_dlls", None)
        if callable(fn):
            fn()
            PRELOAD_STATUS["method"] = "ort.preload_dlls"
        else:
            PRELOAD_STATUS["method"] = "add_dll_directory"
        PRELOAD_STATUS["ok"] = True
    except Exception as exc:  # pragma: no cover - environment dependent
        PRELOAD_STATUS["ok"] = False
        PRELOAD_STATUS["error"] = str(exc)[:300]
    return PRELOAD_STATUS


def build_provider_specs(resolved: List[str]) -> List[Any]:
    """CUDA EP defaults to TF32 tensor-core math on Ampere+/Blackwell (~1e-2 abs drift vs CPU on EDA models).
    Keep full FP32 by default for CPU-aligned judge scores; set EDA_ORT_CUDA_TF32=1 to opt back in."""
    if os.environ.get("EDA_ORT_CUDA_TF32", "0").strip().lower() in ("1", "true", "on"):
        return list(resolved)
    return [(p, {"use_tf32": "0"}) if p == "CUDAExecutionProvider" else p for p in resolved]


PROVIDER_MAP = {
    "cuda": "CUDAExecutionProvider",
    "directml": "DmlExecutionProvider",
    "cpu": "CPUExecutionProvider",
}

REVERSE_PROVIDER_MAP = {
    "CUDAExecutionProvider": "cuda",
    "DmlExecutionProvider": "directml",
    "CPUExecutionProvider": "cpu",
}

DTYPE_TO_NP = {
    "float32": "float32",
    "int64": "int64",
    "int32": "int32",
    "bool": "bool",
}


# ---------------------------------------------------------------------------
# P1-A3: Session LRU cache with a max-session count and an estimated VRAM budget.
# Env knobs (all optional):
#   EDA_ORT_MAX_SESSIONS             max resident sessions (default 3, min 1)
#   EDA_ORT_SESSION_VRAM_BUDGET_MB   estimated GPU budget for resident sessions (default 8192)
# The estimate is `max(128 MB, onnx_file_bytes * 2.5)` (weights + runtime/arena overhead).
# ---------------------------------------------------------------------------
DEFAULT_MAX_SESSIONS = 3
DEFAULT_VRAM_BUDGET_MB = 8192
VRAM_ESTIMATE_FACTOR = 2.5
VRAM_ESTIMATE_FLOOR_BYTES = 128 * 1024 * 1024


def _env_int(name: str, default: int, minimum: int) -> int:
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return max(minimum, int(float(str(raw).strip())))
    except (TypeError, ValueError):
        return default


def estimate_session_vram_bytes(onnx_path: str) -> int:
    try:
        size = os.path.getsize(onnx_path)
    except OSError:
        size = 0
    return max(VRAM_ESTIMATE_FLOOR_BYTES, int(size * VRAM_ESTIMATE_FACTOR))


class SessionCache:
    """LRU cache of ORT sessions; entries are `(session, provider_short, est_vram_bytes)`.

    `est_vram_bytes` is 0 for CPU sessions (they do not consume VRAM) but they still count towards
    `max_sessions`.
    """

    def __init__(self, max_sessions: Optional[int] = None, vram_budget_bytes: Optional[int] = None) -> None:
        self.max_sessions = (
            max(1, int(max_sessions))
            if max_sessions is not None
            else _env_int("EDA_ORT_MAX_SESSIONS", DEFAULT_MAX_SESSIONS, 1)
        )
        self.vram_budget_bytes = (
            max(1, int(vram_budget_bytes))
            if vram_budget_bytes is not None
            else _env_int("EDA_ORT_SESSION_VRAM_BUDGET_MB", DEFAULT_VRAM_BUDGET_MB, 1) * 1024 * 1024
        )
        self.sessions: "OrderedDict[Any, Tuple[Any, str, int]]" = OrderedDict()
        self.evictions_total = 0
        self.last_evicted: List[Dict[str, Any]] = []

    def __len__(self) -> int:
        return len(self.sessions)

    def __contains__(self, key: Any) -> bool:
        return key in self.sessions

    @property
    def estimated_vram_bytes(self) -> int:
        return sum(entry[2] for entry in self.sessions.values())

    def get(self, key: Any) -> Tuple[Any, str, int]:
        self.sessions.move_to_end(key)  # mark most-recently used
        return self.sessions[key]

    def _evict(self, key: Any, reason: str) -> None:
        entry = self.sessions[key]
        del self.sessions[key]
        self.evictions_total += 1
        self.last_evicted.append(
            {"onnx_path": key[0] if isinstance(key, tuple) and key else str(key), "reason": reason, "est_vram_bytes": entry[2]}
        )
        del entry
        gc.collect()

    def make_room(self, new_est_vram_bytes: int) -> bool:
        """Evict LRU sessions until a new session (est. VRAM bytes; 0 = CPU) fits.

        Returns False when the VRAM budget still cannot be met after evicting everything
        (caller should then use the CPU provider for the new session).
        """
        while len(self.sessions) >= self.max_sessions and self.sessions:
            self._evict(next(iter(self.sessions)), "max_sessions")
        if new_est_vram_bytes > 0:
            while self.sessions and self.estimated_vram_bytes + new_est_vram_bytes > self.vram_budget_bytes:
                victim = next((k for k, v in self.sessions.items() if v[2] > 0), None)
                if victim is None:
                    break
                self._evict(victim, "vram_budget")
            return self.estimated_vram_bytes + new_est_vram_bytes <= self.vram_budget_bytes
        return True

    def put(self, key: Any, sess: Any, provider_short: str, est_vram_bytes: int) -> None:
        self.sessions[key] = (sess, provider_short, est_vram_bytes)
        self.sessions.move_to_end(key)

    def clear(self) -> None:
        self.sessions.clear()
        gc.collect()

    def take_evicted(self) -> List[Dict[str, Any]]:
        out = self.last_evicted
        self.last_evicted = []
        return out

    def diagnostics(self) -> Dict[str, Any]:
        return {
            "loaded_sessions": len(self.sessions),
            "max_sessions": self.max_sessions,
            "estimated_vram_bytes": self.estimated_vram_bytes,
            "vram_budget_bytes": self.vram_budget_bytes,
            "evictions_total": self.evictions_total,
        }


def read_exact(stream, n: int) -> bytes:
    chunks = []
    remaining = n
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return b""
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def read_frame(stream) -> Tuple[Dict[str, Any], bytes] | None:
    hdr_len_raw = read_exact(stream, 4)
    if not hdr_len_raw:
        return None
    (hdr_len,) = struct.unpack(">I", hdr_len_raw)
    hdr_bytes = read_exact(stream, hdr_len)
    if len(hdr_bytes) != hdr_len:
        return None
    pay_len_raw = read_exact(stream, 4)
    if len(pay_len_raw) != 4:
        return None
    (pay_len,) = struct.unpack(">I", pay_len_raw)
    payload = read_exact(stream, pay_len) if pay_len > 0 else b""
    if len(payload) != pay_len:
        return None
    return json.loads(hdr_bytes.decode("utf-8")), payload


def write_frame(stream, header: Dict[str, Any], payload: bytes = b"") -> None:
    hdr_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")
    stream.write(struct.pack(">I", len(hdr_bytes)))
    stream.write(hdr_bytes)
    stream.write(struct.pack(">I", len(payload)))
    if payload:
        stream.write(payload)
    stream.flush()


def _detach_ipc_stdout():
    """Detach binary IPC stdout from OS fd 1 and redirect fd 1 + sys.stdout to stderr.

    ONNX Runtime's Python/C++ EP fallback logs (e.g. `***** EP Error *****` on CUDA fallback)
    write directly to stdout/fd 1, which otherwise corrupts the length-prefixed binary IPC stream.
    """
    try:
        sys.stdout.flush()
    except Exception:
        pass
    try:
        ipc_fd = os.dup(1)
        os.dup2(2, 1)
        if sys.platform == "win32":
            import msvcrt  # local import for POSIX portability

            msvcrt.setmode(ipc_fd, os.O_BINARY)
        ipc_stream = os.fdopen(ipc_fd, "wb", buffering=0)
        sys.stdout = sys.stderr
        return ipc_stream
    except Exception:
        return sys.stdout.buffer


def main() -> int:
    stdin = sys.stdin.buffer
    stdout = _detach_ipc_stdout()
    sessions = SessionCache()
    preload_gpu_runtime_dlls()

    while True:
        frame = read_frame(stdin)
        if frame is None:
            break
        header, payload = frame
        op = header.get("op")
        req_id = header.get("request_id")

        def with_req(d: Dict[str, Any]) -> Dict[str, Any]:
            if req_id is not None:
                d["request_id"] = req_id
            return d

        if op == "shutdown":
            sessions.clear()
            write_frame(stdout, with_req({"ok": True, "op": "shutdown"}))
            break

        if op == "ping" or op == "status":
            avail = list(ort.get_available_providers()) if ort is not None else []
            write_frame(
                stdout,
                with_req(
                    {
                        "ok": True,
                        "providers": avail,
                        "ort_version": getattr(ort, "__version__", None) if ort is not None else None,
                        "dll_preload": dict(PRELOAD_STATUS),
                        **sessions.diagnostics(),
                    }
                ),
            )
            continue

        if op == "infer":
            if ort is None or np is None:
                write_frame(
                    stdout,
                    with_req(
                        {
                            "ok": False,
                            "code": "ORT_UNAVAILABLE",
                            "provider_used": "cpu",
                            "error": f"onnxruntime/numpy unavailable: ort={_ORT_ERR}, np={_NP_ERR}",
                        }
                    ),
                )
                continue

            onnx_path = str(header.get("onnx_path", ""))
            model_sha = str(header.get("model_sha256", ""))
            req_providers = [str(p) for p in header.get("providers", ["cpu"])]
            avail = set(ort.get_available_providers())
            resolved = [PROVIDER_MAP[p] for p in req_providers if p in PROVIDER_MAP and PROVIDER_MAP[p] in avail]
            if not resolved:
                resolved = ["CPUExecutionProvider"]

            cache_key = (onnx_path, model_sha, tuple(resolved))
            warning = ""
            try:
                if cache_key not in sessions:
                    # P1-A3: reserve room (LRU eviction by count + estimated VRAM) BEFORE creating the session.
                    wants_gpu = resolved[0] != "CPUExecutionProvider"
                    est_bytes = estimate_session_vram_bytes(onnx_path) if wants_gpu else 0
                    fits = sessions.make_room(est_bytes)
                    if wants_gpu and not fits:
                        warning = (
                            f"estimated session VRAM {est_bytes // (1024 * 1024)} MB cannot fit budget "
                            f"{sessions.vram_budget_bytes // (1024 * 1024)} MB; using CPUExecutionProvider"
                        )
                        resolved = ["CPUExecutionProvider"]
                        est_bytes = 0
                    so = ort.SessionOptions()
                    so.log_severity_level = 3
                    try:
                        try:
                            sess = ort.InferenceSession(
                                onnx_path, sess_options=so, providers=build_provider_specs(resolved)
                            )
                        except Exception:
                            if build_provider_specs(resolved) == resolved:
                                raise
                            # EP option unsupported by this ORT build -> retry with default options.
                            sess = ort.InferenceSession(onnx_path, sess_options=so, providers=resolved)
                    except Exception as gpu_exc:
                        if resolved != ["CPUExecutionProvider"]:
                            warning = f"GPU EP init failed ({gpu_exc}); downgraded to CPUExecutionProvider"
                            sess = ort.InferenceSession(onnx_path, sess_options=so, providers=["CPUExecutionProvider"])
                        else:
                            raise
                    active = sess.get_providers()
                    if not warning and resolved[0] != "CPUExecutionProvider" and (not active or active[0] != resolved[0]):
                        # ORT silently drops an EP whose runtime DLLs fail to load; surface it instead of hiding it.
                        warning = (
                            f"requested {resolved[0]} but session is running on {active[0] if active else 'unknown'} "
                            "(EP failed to load; check CUDA/cuDNN runtime DLLs)"
                        )
                    used_short = REVERSE_PROVIDER_MAP.get(active[0] if active else "CPUExecutionProvider", "cpu")
                    sessions.put(cache_key, sess, used_short, est_bytes if used_short != "cpu" else 0)

                sess, used_short, _est = sessions.get(cache_key)
                if not warning and resolved[0] != "CPUExecutionProvider" and used_short == "cpu":
                    # Cache hit on a session that silently fell back to CPU: keep surfacing it on every response.
                    warning = (
                        f"requested {resolved[0]} but cached session is running on CPUExecutionProvider "
                        "(EP failed to load or VRAM budget exceeded; check CUDA/cuDNN runtime DLLs)"
                    )
                feed: Dict[str, Any] = {}
                for inp in header.get("inputs", []):
                    dt = DTYPE_TO_NP.get(inp["dtype"], "float32")
                    off = int(inp["byteOffset"])
                    ln = int(inp["byteLength"])
                    arr = np.frombuffer(payload, dtype=dt, count=ln // np.dtype(dt).itemsize, offset=off)
                    feed[inp["name"]] = arr.reshape(inp["shape"])

                out_names = [o.name for o in sess.get_outputs()]
                raw_outs = sess.run(out_names, feed)

                out_specs: List[Dict[str, Any]] = []
                out_chunks: List[bytes] = []
                offset = 0
                for name, val in zip(out_names, raw_outs):
                    arr = np.ascontiguousarray(val)
                    raw_bytes = arr.tobytes()
                    out_specs.append(
                        {
                            "name": name,
                            "dtype": str(arr.dtype),
                            "shape": list(arr.shape),
                            "byteOffset": offset,
                            "byteLength": len(raw_bytes),
                        }
                    )
                    out_chunks.append(raw_bytes)
                    offset += len(raw_bytes)

                resp: Dict[str, Any] = with_req(
                    {
                        "ok": True,
                        "provider_used": used_short,
                        "outputs": out_specs,
                    }
                )
                evicted = sessions.take_evicted()
                if evicted:
                    resp["evicted"] = evicted
                resp["loaded_sessions"] = len(sessions)
                if warning:
                    resp["warning"] = warning
                write_frame(stdout, resp, b"".join(out_chunks))
            except Exception as exc:
                write_frame(
                    stdout,
                    with_req(
                        {
                            "ok": False,
                            "code": "INFER_RUNTIME_ERROR",
                            "provider_used": "cpu",
                            "error": str(exc),
                            "loaded_sessions": len(sessions),
                            "evicted": sessions.take_evicted(),
                        }
                    ),
                )
            continue

        write_frame(stdout, {"ok": False, "code": "UNKNOWN_OP", "error": f"Unknown op: {op}"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
