"""Stage 1: Collect 300-600 open-licensed, fully routed .kicad_pcb boards via GitHub API.

Features:
- Fast pooled requests.Session + concurrent tree scanning & raw downloads
- Strict open-source license verification (MIT / Apache / BSD / CERN-OHL / CC-BY)
- Multi-domain queries (Audio/Codec/ADC, MCU/XTAL, DC-DC/Power, USB/ESD, Analog/Op-Amp/SDR)
- Strict routed-board quality filter (filters unrouted drafts, placeholders, zero-IC breakouts)
- Content SHA-256 + structural fingerprint deduplication
- Strict repo-grouped train/val/test = 70/15/15 split with zero leakage assertions
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import math
import os
import random
import re
import subprocess
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import quote

import requests
from requests.adapters import HTTPAdapter

from .kicad_parser import parse_kicad_pcb_text

ALLOWED_SPDX: Set[str] = {
    "MIT",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CERN-OHL-1.2",
    "CERN-OHL-P-2.0",
    "CERN-OHL-S-2.0",
    "CERN-OHL-W-2.0",
    "CC-BY-4.0",
    "CC-BY-3.0",
    "CC-BY-SA-4.0",
    "CC-BY-SA-3.0",
}

# Targeted multi-domain GitHub repo search queries (clean terms, no broken OR syntax!)
SEARCH_QUERIES: List[Tuple[str, str, int]] = [
    ("general_kicad", "topic:kicad-pcb", 2),
    ("general_kicad", "topic:kicad pcb", 2),
    ("open_hw", "topic:open-hardware kicad", 2),
    ("audio_codec", "kicad audio", 1),
    ("audio_codec", "kicad synth", 1),
    ("audio_codec", "kicad dac", 1),
    ("audio_codec", "kicad amplifier", 1),
    ("mcu_xtal", "kicad stm32", 2),
    ("mcu_xtal", "kicad rp2040", 1),
    ("mcu_xtal", "kicad esp32", 1),
    ("mcu_xtal", "kicad nrf52", 1),
    ("dcdc_power", "kicad buck", 1),
    ("dcdc_power", "kicad bms", 1),
    ("dcdc_power", "kicad power supply", 1),
    ("dcdc_power", "kicad motor driver", 1),
    ("usb_esd", "kicad usb", 1),
    ("usb_esd", "kicad ethernet", 1),
    ("usb_esd", "kicad can", 1),
    ("analog_adc", "kicad adc", 1),
    ("analog_adc", "kicad fpga", 1),
    ("analog_adc", "kicad sdr", 1),
    ("analog_adc", "kicad sensor", 1),
    ("audio_codec", "org:wntrblm", 1),
    ("analog_adc", "org:greatscottgadgets", 1),
    ("mcu_xtal", "org:OLIMEX kicad", 1),
    ("mcu_xtal", "org:UnexpectedMaker", 1),
]

BAD_PATH_PARTS = (
    "/backup/", "/backups/", "/old/", "/archive/", "/deprecated/",
    "/template/", "/templates/", "/panel/", "/panelized/", "/jlcpcb_panel",
    "kicad_pcb-bak", "_autosave", "-backups/",
)


def get_gh_token() -> str:
    tok = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if tok:
        return tok.strip()
    out = subprocess.check_output(["gh", "auth", "token"], text=True).strip()
    if not out:
        raise RuntimeError("Could not obtain GitHub token from `gh auth token`.")
    return out


def make_session(token: Optional[str] = None, pool_size: int = 20) -> requests.Session:
    s = requests.Session()
    adapter = HTTPAdapter(pool_connections=pool_size, pool_maxsize=pool_size)
    s.mount("https://", adapter)
    s.mount("http://", adapter)
    hdrs = {"User-Agent": "pcb-gnn-lab-collector/0.2"}
    if token:
        hdrs.update(
            {
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            }
        )
    s.headers.update(hdrs)
    return s


def infer_license_from_text(text: str) -> Optional[str]:
    head = text[:4000].lower()
    if "cern open hardware licence" in head or "cern-ohl" in head:
        if "strongly reciprocal" in head or "cern-ohl-s" in head:
            return "CERN-OHL-S-2.0"
        if "weakly reciprocal" in head or "cern-ohl-w" in head:
            return "CERN-OHL-W-2.0"
        if "permissive" in head or "cern-ohl-p" in head:
            return "CERN-OHL-P-2.0"
        return "CERN-OHL-1.2"
    if "creative commons attribution-sharealike" in head or "cc-by-sa" in head or "cc by-sa" in head:
        return "CC-BY-SA-4.0"
    if "creative commons attribution" in head or "cc-by-4" in head or "cc by 4" in head or "cc-by 4" in head:
        return "CC-BY-4.0"
    if "mit license" in head or "permission is hereby granted, free of charge" in head:
        return "MIT"
    if "apache license" in head and "version 2.0" in head:
        return "Apache-2.0"
    if "redistribution and use in source and binary forms" in head and "neither the name" in head:
        return "BSD-3-Clause"
    if "redistribution and use in source and binary forms" in head:
        return "BSD-2-Clause"
    return None


def api_get(session: requests.Session, url: str, params: Optional[Dict[str, Any]] = None) -> Optional[Any]:
    for attempt in range(3):
        try:
            resp = session.get(url, params=params, timeout=15)
            if resp.status_code == 200:
                return resp.json()
            if resp.status_code in (403, 429):
                reset = resp.headers.get("X-RateLimit-Reset")
                rem = resp.headers.get("X-RateLimit-Remaining", "")
                if rem == "0" and reset:
                    wait = max(2, min(62, int(reset) - int(time.time()) + 2))
                else:
                    wait = 6 * (attempt + 1)
                print(f"[rate-limit] {resp.status_code} on {url[:60]}, sleeping {wait}s...", flush=True)
                time.sleep(wait)
                continue
            if resp.status_code in (404, 409, 422, 451):
                return None
            time.sleep(1.5)
        except requests.RequestException:
            time.sleep(1.5)
    return None


def verify_repo_license(raw_session: requests.Session, repo_obj: Dict[str, Any]) -> Optional[str]:
    lic = repo_obj.get("license") or {}
    spdx = lic.get("spdx_id")
    if spdx in ALLOWED_SPDX:
        return spdx
    # Fast-reject explicit non-allowed licenses (GPL, AGPL, LGPL, CC-BY-NC, etc.)
    if spdx and spdx != "NOASSERTION":
        return None
    # Inspect LICENSE text only when NOASSERTION (catches CERN-OHL & CC-BY hardware repos!)
    if spdx == "NOASSERTION":
        full_name = repo_obj["full_name"]
        branch = repo_obj.get("default_branch", "main")
        for fname in ("LICENSE", "LICENSE.md", "LICENSE.txt"):
            url = f"https://raw.githubusercontent.com/{full_name}/{quote(branch)}/{fname}"
            try:
                r = raw_session.get(url, timeout=6)
                if r.status_code == 200 and r.text:
                    inferred = infer_license_from_text(r.text)
                    return inferred if inferred in ALLOWED_SPDX else None
            except requests.RequestException:
                continue
    return None


def search_candidate_repos(api_session: requests.Session, max_repos: int = 1200) -> List[Dict[str, Any]]:
    seen: Dict[str, Dict[str, Any]] = {}
    t0 = time.time()
    for domain_tag, query, max_pages in SEARCH_QUERIES:
        if len(seen) >= max_repos:
            break
        for page in range(1, max_pages + 1):
            if len(seen) >= max_repos:
                break
            data = api_get(
                api_session,
                "https://api.github.com/search/repositories",
                params={"q": query, "sort": "stars", "order": "desc", "per_page": 100, "page": page},
            )
            if not data or not data.get("items"):
                break
            items = data["items"]
            added = 0
            for r in items:
                if r.get("fork"):
                    continue
                lic = r.get("license") or {}
                spdx = lic.get("spdx_id")
                # Keep explicitly allowed licenses OR NOASSERTION (for CERN-OHL/CC-BY check)
                if spdx not in ALLOWED_SPDX and spdx != "NOASSERTION":
                    continue
                fn = r["full_name"]
                if fn not in seen:
                    seen[fn] = {
                        "full_name": fn,
                        "default_branch": r.get("default_branch", "main"),
                        "stars": r.get("stargazers_count", 0),
                        "license": r.get("license"),
                        "description": r.get("description") or "",
                        "domain_tags": [domain_tag],
                    }
                    added += 1
                elif domain_tag not in seen[fn]["domain_tags"]:
                    seen[fn]["domain_tags"].append(domain_tag)
            print(
                f"[search] ({time.time()-t0:4.1f}s) {domain_tag:13s} p{page} +{added:3d} -> total={len(seen)}",
                flush=True,
            )
            if len(items) < 100:
                break
            time.sleep(2.1)
    return list(seen.values())


def discover_pcb_files_in_repo(
    api_session: requests.Session,
    raw_session: requests.Session,
    repo_info: Dict[str, Any],
    max_per_repo: int = 4,
) -> List[Dict[str, Any]]:
    spdx = verify_repo_license(raw_session, repo_info)
    if not spdx:
        return []
    full_name = repo_info["full_name"]
    branch = repo_info["default_branch"]
    tree = api_get(
        api_session,
        f"https://api.github.com/repos/{full_name}/git/trees/{quote(branch)}?recursive=1",
    )
    if not tree or not isinstance(tree.get("tree"), list):
        return []

    candidates: List[Tuple[int, str, int]] = []
    for entry in tree["tree"]:
        if entry.get("type") != "blob":
            continue
        path = entry.get("path", "")
        low = "/" + path.lower()
        if not low.endswith(".kicad_pcb"):
            continue
        if any(bad in low for bad in BAD_PATH_PARTS):
            continue
        size = int(entry.get("size", 0))
        if not (25_000 <= size <= 16_000_000):
            continue
        score = 0 if 80_000 <= size <= 4_000_000 else 1
        candidates.append((score, path, size))

    if not candidates:
        return []

    candidates.sort(key=lambda x: (x[0], -x[2]))
    picked: List[Dict[str, Any]] = []
    seen_dirs: Set[str] = set()
    for _, path, size in candidates:
        parent = str(Path(path).parent)
        if parent in seen_dirs:
            continue
        seen_dirs.add(parent)
        picked.append(
            {
                "repo": full_name,
                "branch": branch,
                "path": path,
                "size": size,
                "license_spdx": spdx,
                "stars": repo_info["stars"],
                "domain_tags": repo_info["domain_tags"],
                "description": repo_info["description"][:160],
            }
        )
        if len(picked) >= max_per_repo:
            break
    if len(picked) < max_per_repo:
        picked_paths = {p["path"] for p in picked}
        for _, path, size in candidates:
            if path in picked_paths:
                continue
            picked.append(
                {
                    "repo": full_name,
                    "branch": branch,
                    "path": path,
                    "size": size,
                    "license_spdx": spdx,
                    "stars": repo_info["stars"],
                    "domain_tags": repo_info["domain_tags"],
                    "description": repo_info["description"][:160],
                }
            )
            if len(picked) >= max_per_repo:
                break
    return picked


def evaluate_board_in_memory(
    raw_session: requests.Session,
    cand: Dict[str, Any],
    raw_dir: Path,
) -> Optional[Tuple[Dict[str, Any], bytes, Path]]:
    repo = cand["repo"]
    branch = cand["branch"]
    rel_path = cand["path"]
    raw_url = f"https://raw.githubusercontent.com/{repo}/{quote(branch)}/{quote(rel_path)}"
    try:
        resp = raw_session.get(raw_url, timeout=20)
        if resp.status_code != 200:
            return None
        content = resp.content
    except requests.RequestException:
        return None

    if len(content) < 25_000 or b"(kicad_pcb" not in content[:1024]:
        return None

    sha256 = hashlib.sha256(content).hexdigest()
    safe_repo = re.sub(r"[^a-zA-Z0-9._-]", "_", repo)
    safe_stem = re.sub(r"[^a-zA-Z0-9._-]", "_", Path(rel_path).stem)[:44]
    board_id = f"{safe_repo}__{safe_stem}__{sha256[:8]}"
    out_path = raw_dir / f"{board_id}.kicad_pcb"

    try:
        text = content.decode("utf-8", errors="replace")
        board = parse_kicad_pcb_text(text, board_id=board_id, source_path=raw_url)
    except Exception:
        return None

    ics = [c for c in board.components if c.category == "IC" and c.pin_count >= 5 and not c.dnp]
    passives = [
        c for c in board.components
        if c.category in ("R", "C", "L", "FB", "XTAL", "TVS") and not c.dnp
    ]

    if len(ics) < 1 or len(passives) < 8:
        return None
    if board.num_segments < 40 or board.routed_net_ratio < 0.65:
        return None
    if board.board_w_mm < 5.0 or board.board_h_mm < 5.0:
        return None

    ic_pts = [(ic.x, ic.y) for ic in ics]
    min_dists = [min(math.hypot(p.x - ix, p.y - iy) for ix, iy in ic_pts) for p in passives[:80]]
    min_dists.sort()
    med_dist = min_dists[len(min_dists) // 2]
    if not (0.3 <= med_dist <= 45.0):
        return None

    unique_xy = {(round(c.x, 1), round(c.y, 1)) for c in board.components}
    if len(unique_xy) < max(8, len(board.components) // 3):
        return None

    ic_sig = ",".join(sorted(c.value.lower()[:12] for c in ics)[:6])
    struct_fp = hashlib.md5(
        f"{len(ics)}|{len(passives)}|{len(board.nets)}|{ic_sig}".encode("utf-8")
    ).hexdigest()[:12]

    cat_counts = Counter(c.category for c in board.components if not c.dnp)
    rec = {
        "board_id": board_id,
        "repo": repo,
        "branch": branch,
        "path": rel_path,
        "local_file": str(out_path.relative_to(raw_dir.parent.parent)).replace("\\", "/"),
        "license_spdx": cand["license_spdx"],
        "stars": cand["stars"],
        "domain_tags": cand["domain_tags"],
        "sha256": sha256,
        "struct_fp": struct_fp,
        "kicad_version": board.kicad_version,
        "num_footprints": len(board.components),
        "num_ics": len(ics),
        "num_passives": len(passives),
        "num_nets": len(board.nets),
        "num_segments": board.num_segments,
        "num_vias": board.num_vias,
        "num_zones": board.num_zones,
        "routed_net_ratio": round(board.routed_net_ratio, 4),
        "median_passive_ic_mm": round(med_dist, 2),
        "board_w_mm": round(board.board_w_mm, 1),
        "board_h_mm": round(board.board_h_mm, 1),
        "category_counts": dict(cat_counts),
    }
    return rec, content, out_path


def make_repo_grouped_splits(
    records: List[Dict[str, Any]],
    seed: int = 42,
) -> Dict[str, Any]:
    """Strict repo-grouped train/val/test = 70/15/15 split with zero repo or hash overlap."""
    rng = random.Random(seed)
    by_repo: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for rec in records:
        by_repo[rec["repo"]].append(rec)

    repos = list(by_repo.keys())
    rng.shuffle(repos)
    repos.sort(key=lambda r: (-len(by_repo[r]), rng.random()))

    total = len(records)
    targets = {"train": 0.70 * total, "val": 0.15 * total, "test": 0.15 * total}
    counts = {"train": 0, "val": 0, "test": 0}
    split_boards: Dict[str, List[str]] = {"train": [], "val": [], "test": []}
    split_repos: Dict[str, List[str]] = {"train": [], "val": [], "test": []}

    for repo in repos:
        n = len(by_repo[repo])
        best_split = max(
            ("train", "val", "test"),
            key=lambda s: (targets[s] - counts[s]) / max(targets[s], 1.0),
        )
        split_repos[best_split].append(repo)
        for rec in by_repo[repo]:
            split_boards[best_split].append(rec["board_id"])
        counts[best_split] += n

    r_tr, r_va, r_te = set(split_repos["train"]), set(split_repos["val"]), set(split_repos["test"])
    assert r_tr.isdisjoint(r_va) and r_tr.isdisjoint(r_te) and r_va.isdisjoint(r_te), "Repo leakage!"
    id_to_rec = {r["board_id"]: r for r in records}
    sha_sets = {s: {id_to_rec[b]["sha256"] for b in bs} for s, bs in split_boards.items()}
    assert sha_sets["train"].isdisjoint(sha_sets["val"])
    assert sha_sets["train"].isdisjoint(sha_sets["test"])
    assert sha_sets["val"].isdisjoint(sha_sets["test"])

    return {
        "seed": seed,
        "total_boards": total,
        "total_repos": len(repos),
        "split_board_counts": counts,
        "split_repo_counts": {k: len(v) for k, v in split_repos.items()},
        "board_splits": split_boards,
        "repo_splits": split_repos,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Collect open-licensed routed KiCad boards.")
    parser.add_argument("--target", type=int, default=420, help="Target validated boards (300-600).")
    parser.add_argument("--max-per-repo", type=int, default=4, help="Max boards per repo.")
    parser.add_argument("--max-repos", type=int, default=1200, help="Max candidate repos to inspect.")
    parser.add_argument("--tree-workers", type=int, default=10, help="Concurrent GitHub tree scan threads.")
    parser.add_argument("--dl-workers", type=int, default=14, help="Concurrent raw download/parse threads.")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    lab_root = Path(__file__).resolve().parent.parent
    raw_dir = lab_root / "data" / "raw"
    raw_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = lab_root / "data" / "manifest.json"
    splits_path = lab_root / "data" / "splits.json"

    token = get_gh_token()
    api_session = make_session(token=token, pool_size=24)
    raw_session = make_session(token=None, pool_size=24)

    accepted: List[Dict[str, Any]] = []
    seen_sha: Set[str] = set()
    seen_fp: Set[str] = set()
    seen_repos_count: Counter = Counter()

    if manifest_path.exists():
        prev = json.loads(manifest_path.read_text(encoding="utf-8"))
        for rec in prev.get("boards", []):
            if (lab_root / rec["local_file"]).exists():
                accepted.append(rec)
                seen_sha.add(rec["sha256"])
                seen_fp.add(rec["struct_fp"])
                seen_repos_count[rec["repo"]] += 1
        print(f"[resume] Loaded {len(accepted)} existing validated boards.", flush=True)

    if len(accepted) < args.target:
        repos = search_candidate_repos(api_session, max_repos=args.max_repos)
        rng = random.Random(args.seed)
        rng.shuffle(repos)
        # Prioritize explicitly allowed SPDX first (zero extra license fetch) + multi-domain diversity
        repos.sort(
            key=lambda r: (
                0 if (r.get("license") or {}).get("spdx_id") in ALLOWED_SPDX else 1,
                -len(r["domain_tags"]),
                -min(r["stars"], 200),
                rng.random(),
            )
        )

        t0 = time.time()
        chunk_size = 40
        inspected = 0
        repos_with_pcb = 0

        for i in range(0, len(repos), chunk_size):
            if len(accepted) >= args.target:
                break
            repo_chunk = [r for r in repos[i : i + chunk_size] if seen_repos_count[r["full_name"]] < args.max_per_repo]
            if not repo_chunk:
                continue

            # Concurrent GitHub tree scan
            cand_files: List[Dict[str, Any]] = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=args.tree_workers) as ex:
                futs = [
                    ex.submit(discover_pcb_files_in_repo, api_session, raw_session, r, args.max_per_repo)
                    for r in repo_chunk
                ]
                for fut in concurrent.futures.as_completed(futs):
                    found = fut.result()
                    if found:
                        repos_with_pcb += 1
                        cand_files.extend(found)
            inspected += len(repo_chunk)

            # Concurrent in-memory download + parse + routed quality gate; write only on main thread!
            if cand_files:
                with concurrent.futures.ThreadPoolExecutor(max_workers=args.dl_workers) as ex:
                    futs = [ex.submit(evaluate_board_in_memory, raw_session, c, raw_dir) for c in cand_files]
                    for fut in concurrent.futures.as_completed(futs):
                        item = fut.result()
                        if item is None:
                            continue
                        res, content, out_path = item
                        if res["sha256"] in seen_sha or res["struct_fp"] in seen_fp:
                            continue
                        if seen_repos_count[res["repo"]] >= args.max_per_repo:
                            continue
                        if len(accepted) >= args.target:
                            continue
                        out_path.write_bytes(content)
                        seen_sha.add(res["sha256"])
                        seen_fp.add(res["struct_fp"])
                        seen_repos_count[res["repo"]] += 1
                        accepted.append(res)

            # Incremental manifest checkpoint after every chunk
            if accepted:
                manifest_path.write_text(
                    json.dumps(
                        {
                            "total_boards": len(accepted),
                            "unique_repos": len({r["repo"] for r in accepted}),
                            "boards": accepted,
                        },
                        indent=2,
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )

            print(
                f"[progress] accepted={len(accepted):3d}/{args.target} | repos_with_pcb={repos_with_pcb:3d} "
                f"| inspected={inspected:4d}/{len(repos)} | unique_repos={len(seen_repos_count):3d} "
                f"| {time.time()-t0:.1f}s",
                flush=True,
            )

    if len(accepted) > args.target:
        extras = accepted[args.target:]
        accepted = accepted[:args.target]
        for ex in extras:
            (lab_root / ex["local_file"]).unlink(missing_ok=True)

    lic_dist = Counter(r["license_spdx"] for r in accepted)
    dom_dist = Counter(tag for r in accepted for tag in r["domain_tags"])
    manifest = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_boards": len(accepted),
        "unique_repos": len({r["repo"] for r in accepted}),
        "license_distribution": dict(lic_dist),
        "domain_tag_distribution": dict(dom_dist),
        "boards": accepted,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    splits = make_repo_grouped_splits(accepted, seed=args.seed)
    splits_path.write_text(json.dumps(splits, indent=2, ensure_ascii=False), encoding="utf-8")

    print("\n=== Stage 1 Collection Summary ===", flush=True)
    print(f"Total validated routed boards : {manifest['total_boards']}", flush=True)
    print(f"Unique repositories           : {manifest['unique_repos']}", flush=True)
    print(f"License distribution          : {dict(lic_dist)}", flush=True)
    print(f"Domain tag distribution       : {dict(dom_dist)}", flush=True)
    print(f"Split board counts            : {splits['split_board_counts']}", flush=True)
    print(f"Split repo counts             : {splits['split_repo_counts']}", flush=True)


if __name__ == "__main__":
    main()
