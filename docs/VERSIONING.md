# 版本号契约（Versioning Contract）

本文档定义 `JLC(Easy) EDA-Pi Agents` 的两层版本治理规范，自 **`v0.2.0-beta.1`** 起生效。

---

## 一、主发行版本号（Product Release Version）

- **标准**：严格遵循 **SemVer 2.0**：`MAJOR.MINOR.PATCH[-(alpha|beta|rc).N]`
- **Git Tag 格式**：`v<version>`（例如 `v0.2.0-beta.1`）
- **演进规则**：
  - `0.x.y` 阶段：`MINOR` 表示架构级/工作流级里程碑；`PATCH` 表示缺陷修复、提示词与引擎打磨；全链路稳定后进入 `1.0.0`。
  - 预发布频道：`-alpha.N`（内部联调）→ `-beta.N`（公开/内测 Beta）→ `-rc.N`（发布候选，仅修阻断项）。

### 单一真相源与全包锁步（Lockstep）
唯一真相源为仓库根 [package.json](../package.json) 的 `version` 字段，由 [scripts/version.mjs](../scripts/version.mjs) 统一读写与门禁校验（`bun run version:check` 在 `bun run release` 前自动执行）：

1. `package.json`
2. `packages/protocol/package.json`
3. `packages/protocol/src/constants.ts`（`APP_VERSION` / `DAEMON_VERSION`）
4. `packages/agent-daemon/package.json`
5. `packages/pinion-ui/package.json`（同步透出到 `/api/health`、顶栏版本徽标与 `User-Agent`）
6. `packages/desktop/package.json`（`electron-builder` 打包产物直接消费）
7. `packages/eda-core/Cargo.toml`（`eda-core-cli --version` 与 `VERSION` 命令实时回显 `CARGO_PKG_VERSION`）

同步升版命令：
```bash
bun run version:set 0.3.0-beta.1
bun run version:check
```

---

## 二、解耦的内部资产版本（不随主版本号硬绑定）

以下资产按自身兼容性独立演进，仅在 `release/manifest.json` 中固化发版快照，避免日常修复触发用户重复下载权重或重建本地库：

1. **协议与状态 Schema**：
   - `PROTOCOL_VERSION`（当前 `1.0.0`）及工作流/门禁 Schema（`pcb-brief/v1`、`pcb-floorplan/v1`、`pcb-gate-state/v2`、`eda-pi.neural-models.v1`）仅在破坏性结构变更时升大版本；Beta 版本间保持向后兼容或自动迁移。
2. **神经网络权重（ONNX）**：
   - 由 `packages/agent-assets/models/manifest.json` 按模型独立治理版本号与 `sha256`（`Draft`、`Draft-Judge`、`Macro`、`Micro`、`Micro-Judge` 及 Rust `Sense`），发版时汇总写入 `release/manifest.json`。
3. **蒸馏知识包与用户持久化数据**：
   - `distilled-rag-pack.json` 独立维护 `schema_version`（当前 `4.0.0`）。
   - **升级保护契约**：默认发行形态为 **标准桌面发行安装包（Windows NSIS `*-setup.exe` / Linux `.deb`，全链路内置 Bun + 零 Python `onnxruntime-node` DirectML/CPU + 离线 Embedding/Reranker 引擎，产出至 `release/dist/` 并附 `SHA256SUMS.txt`）**。跨 Beta 升级时，用户私有资产与运行目录（桌面安装版默认 `%APPDATA%\JLC EDA-Pi Agents\` 或显式 `portable.txt` / `EDA-Pi-Data\`，以及源码运行态的 `data/memory/parts-memory.db`、`parts-vectors.db`、`release/agent/workspaces/`、`release/agent/pi-home/{auth.json,models.json,sessions}`、`packages/pinion-ui/data/pinion.db`）**严禁被覆盖或清空**。
