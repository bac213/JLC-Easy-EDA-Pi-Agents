# eda-core 布局算法原型

这是独立的 Rust 2021 库。它移植 `packages/agent-daemon/src/pcb/peripheralSolver.ts` 的外围件平移搜索。当前 daemon 仍用 TypeScript。Rust 库尚未进入打板和确认路径。

`solve_peripherals(&PlacementProblem)` 接收已经选好姿态的器件、目标焊盘、可用区域、障碍、间距、网格和最大脚距。输入坐标为整数纳米，Y 向上。输出为按 ID 排序的相对位移。库内不接触工程、编辑器、模型或网络。评分含浮点运算，必须通过同输入对照才可评价差异或提速。

## 本地验证

从仓库根目录依次执行。第一行只复核 TypeScript 参考结果。第二行运行单线程 Rust 测试，逐件比对 ID、顺序和位移，并检查障碍重复、输入顺序、非法坐标、舍入与大整数距离。第三行单独运行需要标准输入的回放测试，覆盖姿态搜索与邻件重排触发的求解调用。

```powershell
node packages/agent-daemon/scripts/pcb-rust-fixtures.mjs
cargo test --manifest-path packages/eda-core/Cargo.toml --offline -j 1 -- --test-threads=1
node packages/agent-daemon/scripts/pcb-rust-fixtures.mjs --replay
```

没有 Cargo 时也能用 Rust 编译器直接构建测试。

```powershell
rustc --edition=2021 --test packages/eda-core/src/lib.rs -C codegen-units=1 -o "$env:TEMP/eda-core-test.exe"
& "$env:TEMP/eda-core-test.exe" --test-threads=1
```

`src/fixtures.txt` 只包含合成问题。每行依次存放场景名、两个边界框、间距、步长、最大脚距、障碍数量及边界框、器件数量及各器件的 ID、边界框、焊盘与目标坐标，最后是参考解数量和各组 ID、X 位移、Y 位移。修改 TS 搜索策略后，审查差异再用 `--update` 显式更新样本。

如需附加本机离线快照，使用 `node packages/agent-daemon/scripts/pcb-rust-fixtures.mjs --scene <快照路径>`。支持与 `eval-pcb-placement.mjs` 相同的 v1 格式，另可提供顶层 `toggled` 位号数组，复现人工归属。工具在内存中打包现有 TypeScript 求解流程。每次求解返回时立即复制输入输出，防止后续追加的邻件混入参考解。通过标准输入向 Rust 传递整数几何和保持排序的匿名 ID。快照不能和 `--update` 同用。测试只比较单次平移求解结果，不会接触画布。

## 2026-12-15 本机验证

Windows x64 GNU，Rust 1.100.1，Node 22.23.0。17 组合成场景中的 324 次求解，以及 24 件与 23 件两份历史快照中的各 161 次求解，顺序和位移全部一致。另用临时生成的 80 组不同尺寸和障碍样本交叉核对，未发现差异。历史数据和临时样本未入库。

24 件、26 个障碍的初始平移问题，两端分别预热 10 次后连续测量 31 次。Rust 以 `-C opt-level=3 -C codegen-units=1` 编译。单次中位耗时 TypeScript 2.84 ms，Rust 约 0.47 ms。仅计进程内求解，未计序列化、跨进程传输、姿态选优、引线预估或界面响应。不能据此推算整次预览的提速。

下一步验证批量调用、取消机制与端到端耗时。旋转选优、引线预估、授权、独立几何复核和回读仍由原有流程负责。
