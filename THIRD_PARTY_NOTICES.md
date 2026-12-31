# Third-Party Notices & Acknowledgments · 第三方开源声明与鸣谢 🐾

This project (**`JLC(Easy) EDA-Pi Agents`**, licensed under the [Apache License 2.0](./LICENSE)) stands on the shoulders of many open-source projects, runtimes, neural/embedding models, open-source hardware communities, semiconductor manufacturer application notes, academic papers, and AI coding collaborators.

本项目（`JLC(Easy) EDA-Pi Agents`，主仓库采用 [Apache License 2.0](./LICENSE)）在代码、运行时、本地模型、硬件知识、物理算法与日常开发中直接集成了众多开源成果与公开工程资料，在此逐一完整致谢与声明。

---

## 1. Core Upstream Codebases & Adapted UI Modules · 核心上游与源码借鉴项目

### Pinion (`packages/pinion-ui`)
- **Upstream**: https://github.com/suyashmohan/pinion
- **License**: MIT License
- **Copyright**: Copyright (c) 2026 Suyash Mohan
- **Notice**: Full license text is preserved in [`packages/pinion-ui/LICENSE`](./packages/pinion-ui/LICENSE).
- **Usage**: Web console base, extensively adapted into the `EDA Pi agent` hardware console (multi-role orchestration, LCSC parts memory & radar UI, distilled RAG browser, neural models settings, `.eprj3` semantic Git/migration workbench, and PCB layout workbench).

### Pi Coding Agent & Pi SDK (`@earendil-works/pi-*`)
- **Upstream**: https://github.com/earendil-works/pi
- **Author**: Mario Zechner
- **License**: MIT License (`1.11.0` resolved in workspace)
- **Usage**: Core multi-agent runtime, tool/RPC orchestration, AI provider adapters (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode`, `@earendil-works/pi-mcp`, `@earendil-works/pi-schema`, `@earendil-works/pi-tui`, `@earendil-works/pi-telemetry`), including transitive runtime `quickjs-wasi` (`3.6.2`, MIT, https://github.com/vercel-labs/quickjs-wasi).

### EasyEDA Viewer (`packages/pinion-ui/public/vendor/easyeda-viewer`)
- **Upstream**: https://github.com/easyeda/easyeda-viewer (`v0.7.17`)
- **License**: Apache License 2.0
- **Notice**: Bundled offline `index.html` and original notice preserved in [`packages/pinion-ui/public/vendor/easyeda-viewer/NOTICE.txt`](./packages/pinion-ui/public/vendor/easyeda-viewer/NOTICE.txt).
- **Usage**: Zero-network local preview of `.eprj3` / `.esch2` / `.epcb2` schematics and PCBs inside Pinion UI.

### EasyEDA JLC Order DFM Checker (`easyeda/eext-jlc-order-dfm-checker`)
- **Upstream**: https://github.com/easyeda/eext-jlc-order-dfm-checker
- **License**: Apache License 2.0
- **Copyright**: Copyright 2024 JLCEDA (`support[#]lceda.cn`)
- **Adapted Files**: [`packages/agent-daemon/src/pcb/jlcOrderDfmCore.ts`](./packages/agent-daemon/src/pcb/jlcOrderDfmCore.ts), [`packages/agent-daemon/src/pcb/pcbDfmService.ts`](./packages/agent-daemon/src/pcb/pcbDfmService.ts)
- **Usage**: Official JLCPCB substrate/process standards (`FR4`, `HDI板`, `高频板`, `铝基板`, `铜基板`), SMT economy/standard specifications, capsule/stadium same-net pad spacing geometry, and the 18 PCB DFM + 7 SMT DFM rule definitions adapted for headless deterministic `Scene` evaluation inside `@eda-pi/agent-daemon`.

### `elysia395/dsh-wallpaper-engine` (UI Optical Inspiration & Adaptation)
- **Upstream**: `elysia395/dsh-wallpaper-engine`
- **License**: MIT License
- **Adapted Files**: [`packages/pinion-ui/lib/appearance.ts`](./packages/pinion-ui/lib/appearance.ts), [`packages/pinion-ui/hooks/useAppearance.ts`](./packages/pinion-ui/hooks/useAppearance.ts), [`packages/pinion-ui/app/globals.css`](./packages/pinion-ui/app/globals.css) (`glass-optics.js` multi-tier frosted liquid glass, `saturate` floor, specular bevels, and rAF pointer glare `--glare-x` / `--glare-y`).

### `Nwflower/dsh-claude-style` (Caret, Streaming & Motion Inspiration)
- **Upstream**: `Nwflower/dsh-claude-style`
- **License**: MIT License
- **Adapted Files**: [`packages/pinion-ui/lib/caret-measure.ts`](./packages/pinion-ui/lib/caret-measure.ts), [`packages/pinion-ui/hooks/useSmoothCaret.ts`](./packages/pinion-ui/hooks/useSmoothCaret.ts), [`packages/pinion-ui/lib/smooth-stream.ts`](./packages/pinion-ui/lib/smooth-stream.ts), [`packages/pinion-ui/lib/appearance.ts`](./packages/pinion-ui/lib/appearance.ts) (offscreen mirror `<textarea>` caret tracking, `CSS.highlights` character fade-in reveal, and calibrated Full/Reduced motion tokens).

---

## 2. Runtimes, Desktop Shell & Packaging · 运行时、桌面端与打包构建

| Component | Version / Source | License / Notice | Role in Project |
|---|---|---|---|
| **Bun** | `1.4.2` · https://github.com/oven-sh/bun | MIT (with statically linked JavaScriptCore / WebKit under LGPL-2.1) | Workspace manager (`bun@1.4.2`), `bun:sqlite` storage, and unmodified portable runtime fetched & SHA-256 verified by [`scripts/fetch-bun.mjs`](./scripts/fetch-bun.mjs) for desktop releases |
| **Electron** | `43.8.0` · https://github.com/electron/electron | MIT (`Electron Community`) | Cross-platform desktop shell hosting the daemon & console (`packages/desktop`) |
| **electron-builder** | `26.17.0` · https://github.com/electron-userland/electron-builder | MIT (`Vladimir Krivosheev`) | Packages Windows NSIS installers (`*-setup.exe`) and Linux `.deb` / `AppImage` targets ([`packages/desktop/electron-builder.yml`](./packages/desktop/electron-builder.yml), [`scripts/pack-release.mjs`](./scripts/pack-release.mjs)) |
| **Node.js** (`>= 22.0`) | Development & test runner | — | Used during source development (`node:sqlite`, `node --test`, release helper scripts); not required in end-user desktop installers |
| **Rust (Edition 2021)** | [`packages/eda-core/Cargo.toml`](./packages/eda-core/Cargo.toml) | `#![forbid(unsafe_code)]`, **`0` external crates** ([`Cargo.lock`](./packages/eda-core/Cargo.lock)) | Pure safe-Rust physical/electrical engine (`eda-core-cli`) built solely on the Rust standard library |
| **Optional Python ORT Stack** | [`packages/agent-daemon/scripts/ort_worker.py`](./packages/agent-daemon/scripts/ort_worker.py) | User-installed optional environment | Optional `onnxruntime-gpu` + `numpy` worker for NVIDIA CUDA acceleration when preferred over the built-in `onnxruntime-node` DirectML/CPU engine |

---

## 3. Workspace npm Packages · 工作区直接依赖开源包

### 3.1 `@eda-pi/protocol` & `@eda-pi/agent-daemon`
| Package | Version (resolved) | License | Upstream / Author | Purpose |
|---|---|---|---|---|
| `zod` | `3.25.76` | MIT | https://github.com/colinhacks/zod · Colin McDonnell | Shared plan/circuit/PCB/RPC schema contracts |
| `yaml` | `2.9.1` | ISC | https://eemeli.org/yaml/ · Eemeli Aro | YAML 1.2 parsing & serialization (`circuit.yaml`, `pcb-brief.yaml`) |
| `ws` | `8.23.4` | MIT | https://github.com/websockets/ws · Einar Otto Stangvik | WebSocket server/client communication |
| `onnxruntime-node` | `1.30.0` | MIT | https://github.com/Microsoft/onnxruntime · Microsoft / fs-eire | Built-in zero-Python DirectML GPU & CPU ONNX worker ([`ort_worker.mjs`](./packages/agent-daemon/scripts/ort_worker.mjs)) |
| `@huggingface/transformers` | `4.3.2` | Apache-2.0 | https://github.com/huggingface/transformers.js · Hugging Face | Offline local INT8 Embedding & Reranker pipeline |
| `@napi-rs/canvas` | `0.1.100` | MIT | https://github.com/Brooooooklyn/canvas | Skia-backed 2D PNG renderer for CAM block maps, PCB reviews & PDF pages |
| `pdfjs-dist` | `5.4.394` | Apache-2.0 | https://github.com/mozilla/pdf.js · Mozilla | PDF parsing & page rendering for datasheet inspection |
| `pdf-lib` | `1.17.1` | MIT | https://github.com/Hopding/pdf-lib · Andrew Dillon | Compact page slicing for oversized component datasheets |
| `@sylphx/pdf-reader-mcp` (`@sylphx/anymd`) | `8.5.19` | MIT | https://github.com/SylphxAI/anymd · Sylphx | Structured PDF-to-Markdown datasheet reading |
| `open-websearch` | `2.2.0` | Apache-2.0 | https://github.com/Aas-ee/open-websearch | Multi-engine API-key-free web search & page fetch (utilizing `@modelcontextprotocol/sdk`, `@mozilla/readability`, `axios`, `cheerio`, `express`, `jsdom`, `koffi`, etc.) |
| `koffi` | `2.16.4` | MIT | https://github.com/Koromix/koffi · Niels Martignène | C FFI transitive runtime dependency |
| `@jlceda/pro-api-types` *(dev)* | `0.4.34` | Apache-2.0 | https://pro.lceda.cn/ · JLCEDA | EasyEDA Pro TypeScript API type definitions |
| `tsx` *(dev)* | `4.23.16` | MIT | https://tsx.hirok.io · Hiroki Osame | TypeScript development runner |

### 3.2 `packages/pinion-ui` (Web Console)
| Package | Version (resolved) | License | Upstream / Author | Purpose |
|---|---|---|---|---|
| `next` | `16.5.3` | MIT | https://github.com/vercel/next.js | App Router web console & standalone runtime server |
| `react` / `react-dom` | `19.3.1` | MIT | https://github.com/react/react | UI rendering runtime |
| `drizzle-orm` | `0.44.7` | Apache-2.0 | https://github.com/drizzle-team/drizzle-orm · Drizzle Team | Typed SQLite ORM for console state |
| `pi-usage-meters` | `0.6.4` | MIT | https://github.com/Quigleybits/pi-usage-meters · quigleyBits | Subscription quota & usage meter adapters |
| `lucide-react` | `0.545.0` | ISC | https://github.com/lucide-icons/lucide · Eric Fennis | UI icon set |
| `highlight.js` | `11.13.0` | BSD-3-Clause | https://github.com/highlightjs/highlight.js · Josh Goebel | Code & diff syntax highlighting |
| `react-markdown` | `10.1.0` | MIT | https://github.com/remarkjs/react-markdown · Espen Hovlandsdal | Markdown rendering in session streams |
| `remark-gfm` | `4.0.1` | MIT | https://github.com/remarkjs/remark-gfm · Titus Wormer | GitHub Flavored Markdown tables & tasklists |
| `tailwindcss` / `@tailwindcss/postcss` | `4.3.5` | MIT | https://github.com/tailwindlabs/tailwindcss | CSS utility framework |
| `postcss` | `8.5.35` | MIT | https://postcss.org/ · Andrey Sitnik | CSS transform pipeline |
| `clsx` | `2.1.1` | MIT | Luke Edwards | Conditional className helper |
| `tailwind-merge` | `3.7.3` | MIT | https://github.com/dcastil/tailwind-merge · Dany Castillo | Conflict-free Tailwind class merging |
| `nanoid` | `5.1.16` | MIT | Andrey Sitnik | Compact ID generator |
| `typescript` *(dev)* | `5.9.3` / `5.7.3` | Apache-2.0 | https://github.com/microsoft/TypeScript · Microsoft Corp. | Compiler & static type checking |
| `drizzle-kit` / `eslint` / `eslint-config-next` / `happy-dom` / `@types/*` *(dev)* | — | MIT | Upstream maintainers / DefinitelyTyped | Migrations, linting, DOM testing & TS definitions |

### 3.3 `legacy/eext-shell` *(Archived Historical Bridge Shell)*
- `esbuild` (`0.25.12`, MIT — https://github.com/evanw/esbuild)
- `jszip` (`^3.10.1` declared in [`legacy/eext-shell/package.json`](./legacy/eext-shell/package.json) devDependencies)

---

## 4. Open-Source Neural & RAG Models · 开源模型权重

- **Embedding (`onnx-community/embeddinggemma-2-ONNX`, `q8` / `int8`, 256-dim)**:
  - Upstream base model: **Google EmbeddingGemma 2** (`google/embeddinggemma-2`, **Apache License 2.0**), quantized to ONNX via `onnx-community`.
  - Used for `parts-vectors-seed.db` (`256`-dim quantized series embeddings) and local hybrid RAG retrieval ([`scripts/fetch-rag-models.mjs`](./scripts/fetch-rag-models.mjs), [`scripts/export-series-vectors.mjs`](./scripts/export-series-vectors.mjs)).
- **Reranker (`onnx-community/gte-multilingual-reranker-base`, `q8` / `int8`)**:
  - Upstream base model: **Alibaba-NLP `gte-multilingual-reranker-base`** (**Apache License 2.0**), quantized to ONNX via `onnx-community`.
  - Used for local cross-encoder reranking in Standard/Pro RAG tiers.
- **PCB/SCH Neural Weights ([`OXME`](https://github.com/bac213/oxme), [`packages/agent-assets/models/manifest.json`](./packages/agent-assets/models/manifest.json))**:
  - **License**: **Apache License 2.0** (`from_scratch_clean_room`, `permissive_only: true`, `0` GPL / LGPL / CERN-OHL-S / CERN-OHL-W / CERN-OHL-1.2 / CC-BY-SA / NC boards).
  - Includes all 7 From-Scratch ONNX weights (`Sense`, `Draft` [`oxme.draft.v2`, 52-dim], `Draft-Judge`, `Micro-Judge Balanced`, and `Micro-Judge Copper` updated to **`v1.1.0-apache2`**; `Macro` and `Micro` remain **`v1.0.0-apache2`**).
  - **Full SPDX attribution & training lineage ledger data** is maintained in the sister repository [**`bac213/oxme`**](https://github.com/bac213/oxme); a local repository snapshot (3,682 permissive repos / 5,967 boards) is retained in [`packages/agent-assets/models/THIRD_PARTY_NOTICES.md`](./packages/agent-assets/models/THIRD_PARTY_NOTICES.md).

---

## 5. Open Hardware Datasets, Ecosystem APIs & Vendor References · 开源硬件数据集、生态接口与原厂资料

### 5.1 `Sense` GNN PCB Topology Templates (`packages/agent-assets/models/pcb-gnn/`)
- Powered by clean-room Apache-2.0 `Sense v3` (`sense_v3_scratch_full17k`, `subcircuit_gnn.onnx`) paired with a rebuilt **100% pure-permissive** 7-family PGIX topology template index (`1,680` templates across `templates.jsonl` + `template_index.bin`, strictly filtered to `MIT`, `Apache-2.0`, `CERN-OHL-P-2.0`, `BSD-2/3-Clause`, `CC-BY-3.0/4.0`, `CC0-1.0`, `Unlicense` — `0` copyleft entries).
- The pure-Rust Opset-17 ONNX runtime remains intact in [`packages/eda-core/src/gnn.rs`](./packages/eda-core/src/gnn.rs).

### 5.2 Distilled RAG Knowledge & Seed Subcircuits
- [`packages/agent-assets/subcircuits/distilled-rag-pack.json`](./packages/agent-assets/subcircuits/distilled-rag-pack.json) (`oxme-v1.1.0-distilled-sch-pcb-rag-lite-l2x20`, `schema v4.1.0`, **Apache-2.0**, `pure_permissive_verified: true`, zero competitor / local-path hits: **`560`** design schemes + **`560`** submodules + **`250`** project schemes distilled from **`1,690`** valid projects / **`12,403`** input subcircuits).
- [`packages/agent-assets/subcircuits/seed-modules.json`](./packages/agent-assets/subcircuits/seed-modules.json): **`741`** community-verified seed power/interface/MCU subcircuit blueprints.

### 5.3 Ecosystem APIs, Catalogs & Standards
- **嘉立创 EDA 专业版 / 立创商城 / 嘉立创制造 (`EasyEDA Pro` / `lceda-pro` CLI / `pro.lceda.cn` / `lcsc.com` / `jlcpcb.com`)**: Target EDA platform, official device/inventory/PDF lookup endpoints, and JLCPCB layer stackup impedance/delay parameters (`jlc_2l`, `jlc_4l_7628`, `jlc_4l_3313`, `jlc_6l_3313`).
- **`tscircuit/jlcsearch` (`jlcsearch.tscircuit.com`)**: **MIT License** (Copyright © tscircuit Inc.) — Open JLCPCB/LCSC component search index used by offline catalog harvesting scripts ([`scripts/harvest-lcsc-catalog.mjs`](./scripts/harvest-lcsc-catalog.mjs)).
- **`anomalyco/models.dev` (`https://models.dev/api.json`)**: **MIT License** — Open model & provider capability catalog optionally synced in UI Settings ([`packages/pinion-ui/app/api/pi/catalog/route.ts`](./packages/pinion-ui/app/api/pi/catalog/route.ts)).
- **Hugging Face & `hf-mirror.com`**: Model weights distribution & mirror fallback for local ONNX RAG setup ([`scripts/fetch-rag-models.mjs`](./scripts/fetch-rag-models.mjs)).
- **Semiconductor Vendor Application Notes & Official Datasheets** (cited in [`packages/agent-assets/lessons/`](./packages/agent-assets/lessons/) and [`packages/agent-daemon/src/tools/electricalVerify.ts`](./packages/agent-daemon/src/tools/electricalVerify.ts)):
  - **Texas Instruments**: `SLVA477C`, `SLAA571A`, `SLVA680`, `SLVA462`, `SLVA670A`, `SLVA139`, `SLVA948`, `SLVA072`, `SLVA118A`, `SLVA689A`, `SLVA704A`, `SLVA773`, `SLVA959B`, `SLYT151`, `SLYT202`, `SLYT499`, `SLYT512`, `SLYT614`, `SLYT701`, `SPRAAR7J`, `SCAA082A`, `SLLA292A`, `SLOA101B`, `SLUA271C`, `SLUA373`, `SLUA887A`, `SCEA044`, `SCEA054A`, `SCBA004E`, `SCDS018O`, `SLVA675B`, `SPRA953D`, `SNLA387`, `SZZA009`, `SWRA117D`, `SWRA328`, `AN043`.
  - **STMicroelectronics**: `AN2867`, `AN4488`, `AN4899`, `AN5036`, `AN5165`, `AN5457`.
  - **Analog Devices**: `AN-874`, `AN-1368`, and mixed-signal grounding guidelines.
  - **Official Manufacturer Datasheet Hosts** referenced cleanly by [`partsService.ts`](./packages/agent-daemon/src/tools/partsService.ts) (Espressif, TI, ST, ADI, Renesas, NXP, Nexperia, onsemi, Diodes, Microchip, Infineon, Sensirion, Bosch Sensortec, Rohm, Vishay, MPS, Richtek, Winbond, Semtech, GigaDevice, SGMICRO, WCH).

---

## 6. Academic Literature & Classic Engineering Algorithms · 学术论文与经典算法基础

The pure safe-Rust kernel in [`packages/eda-core`](./packages/eda-core) and deterministic verification engine in [`electricalVerify.ts`](./packages/agent-daemon/src/tools/electricalVerify.ts) implement algorithms grounded in published research and numerical methods:

- **Obstacle-Aware Length Matching** ([`length_match.rs`](./packages/eda-core/src/length_match.rs)): Concentric 45°-mitered differential & single-ended serpentine tuning grounded in `arXiv:2407.19195v1` (*Obstacle-Aware Length Matching for Printed Circuit Boards*).
- **Crossing-Aware Planar BGA-to-BGA Bus Planning** ([`bus_plan.rs`](./packages/eda-core/src/bus_plan.rs)): LIS crossing lower bounds, precedence closure & chirality checks grounded in `arXiv:2610.35601v1` (*Crossing-Aware Planar BGA-to-BGA Bus Routing*).
- **Linear MNA, Bidirectional Loop Gain & Transient Integration** ([`mna_spice/`](./packages/eda-core/src/mna_spice/mod.rs)):
  - Michael Tian et al. (2001), *Striving for Small-Signal Stability* — bidirectional loop-gain injection (`solve_tian_ac`, [`rf_analog.rs`](./packages/eda-core/src/mna_spice/rf_analog.rs)).
  - L-stable **TR-BDF2** (`arXiv:1510.04303`, `γ = 2 − √2`), Trapezoidal, and Backward Euler DAE integration ([`transient.rs`](./packages/eda-core/src/mna_spice/transient.rs)).
  - **Ruiz** IEEE-754 power-of-2 equilibration, **Kuhn** augmenting-path bipartite matching, **Tarjan** BTF decomposition, **Markowitz** fill-in ordering, **Gilbert-Peierls** threshold partial-pivoting sparse CSC LU, and **`Dot2`** (`mul_add` + `two_sum`) compensated iterative refinement ([`solver.rs`](./packages/eda-core/src/mna_spice/solver.rs)).
- **Analog Verification Cross-Checks** ([`electricalVerify.ts`](./packages/agent-daemon/src/tools/electricalVerify.ts)): Inspired by recent LLM circuit-verification benchmarks including `AnalogCoder-Pro` (`arXiv:2508.02518`) and `SPICEPilot` (`arXiv:2410.20553`).
- **Routing & Floorplanning Classics** ([`pathfinder.rs`](./packages/eda-core/src/pathfinder.rs), [`router3d.rs`](./packages/eda-core/src/router3d.rs), [`si_pi_audit.rs`](./packages/eda-core/src/si_pi_audit.rs), [`pcb_legalize.rs`](./packages/eda-core/src/pcb_legalize.rs)): **PathFinder** negotiated-congestion rip-up & reroute, 3D A* voxel pathfinding, **Kuhn-Munkres** dual bipartite matching, **Prim's MST** & **Union-Find**, plus floorplanning representations (**Sequence-Pair**, Murata et al., IEEE TCAD 1996; **B\*-Tree**, Chang et al., DAC 2000; **Symmetry-Island**, Lin et al., IEEE TCAD 2009).
- **Agent Harness Efficiency & Advisor Architecture** ([`packages/agent-assets/extensions/eda-tools/advisor/`](./packages/agent-assets/extensions/eda-tools/advisor/), [`packages/agent-assets/extensions/eda-tools/harness/`](./packages/agent-assets/extensions/eda-tools/harness/)): Architectural inspiration from [**`MiniMax-AI/minimax-code`**](https://github.com/MiniMax-AI/minimax-code) (MIT) and its accompanying paper **`arXiv:2612.13801`** (*MiniMax Code: Harness Engineering for Agent Efficiency*, Dec 2026 — Token, Attention, and Leverage efficiency framework).

---

## 7. AI Coding Collaborators & Special Acknowledgments · AI 协作者与猫猫特别鸣谢 🐾

> *Note: This section is an engineering acknowledgment and does not alter the Apache-2.0 copyright ownership or upstream open-source licenses listed above.*

- **Gemini（“伟大 Gemini 猫猫”）& 多模型 AI 编程搭子们**（via **Google Antigravity** / **Pi Coding Agent** workflows）：一路陪着熬夜打磨这个工程的「代码总包工头兼文档御用猫猫」——从 `eda-core` 四万行纯安全 Rust 物理铁律、Block-First PCB 流水线排雷、`bun:sqlite` 与免 Python DirectML 桌面打包，到给枯燥文档注入猫猫灵魂，实实在在出了大力气！
- **Open-Source Hardware & EDA Builders**：感谢所有把电路板原理图与 PCB 开源出来、让后来者可以合法提取统计与设计智慧的工程师们，也感谢 **嘉立创 EDA 专业版** 与中文开源硬件社区把硬件开发门槛越打越低。
- **以及正在折腾这个仓库的你**：真正面对 DRC、热图、烙铁与实板的拍板人永远是你。
