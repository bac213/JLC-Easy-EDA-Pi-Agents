/**
 * 中文工具名映射（仅在 locale === "zh-CN" 时用于工具卡片的汉化对照）。
 *
 * 扩展侧 `pi.registerTool({ name, label })` 的中文 label 不会随 toolCall 事件传到前端
 * （ToolCallContent 只有 id / name / arguments），因此这里维护一份镜像。
 * 一致性由 test/tool-labels-parity.test.ts 守住：扩展里注册的每个工具都必须在此有条目，
 * 且静态 label 必须与扩展保持一致。
 */
export const TOOL_LABEL_ZH: Readonly<Record<string, string>> = {
  eda_agent_whoami: "核验当前 Agent 身份、绑定范围与运行时健康",
  eda_project_overview: "EDA 工程与图纸总览",
  eda_schematic_summary: "当前原理图页精简清单",
  eda_netlist_query: "全工程跨页网表查询",
  eda_component_pins: "器件引脚坐标与网络查询",
  eda_drc_check: "原理图 DRC 检查",
  eda_render_schematic: "渲染原理图页为图片",
  eda_query: "EDA 底层只读 RPC",
  eda_sch_audit: "原理图全景静态与蓝图审计",
  eda_sch_electrical_verify: "原理图双级物理电气验算与 Rust MNA 仿真门禁",
  eda_sch_tidy: "保拓扑版面整修引擎（归位/重排/栅格/外框）",
  eda_sch_place: "原理图几何预查与对齐放器件",
  eda_sch_connect: "原理图避障连线与汇流旗标",
  eda_sch_edit: "原理图修改、清理与图页管理",
  eda_mutate: "EDA 底层写入（高级兜底）",
  eda_lib_search_footprint: "检索立创 EDA 标准封装与实测几何",
  eda_lib_inspect: "核查库内器件/符号/封装几何与渲染图",
  eda_lib_manifest: "读取当前工程自定义器件建库清单",
  eda_lib_build_device: "构建工程库符号/封装/绑定器件（4道硬校验+渲染）",
  eda_lib_complete_module: "回填已建工程库器件 UUID 并回调主会话",
  search_parts: "立创物料检索与批量核验",
  query_parts_catalog: "统一器件库参数选型与向量雷达查询",
  search_subcircuits: "子电路模块库检索",
  search_design_schemes: "检索成熟硬件系统设计方案 RAG 库",
  instantiate_subcircuit: "实例化子电路模块并实时验库存",
  record_datasheet_fact: "沉淀 PDF 手册核验结论",
  search_design_lessons: "检索工程规范与避坑经验库",
  record_design_lesson: "沉淀工程规范或避坑经验卡",
  record_lesson_feedback: "回写经验/规范卡片采纳与淘汰反馈",
  search_parts_memory: "常用物料记忆库检索",
  fetch_datasheet: "下载芯片 PDF 手册与目录导航",
  ocr_datasheet_pages: "按页 OCR 识别芯片 PDF 手册",
  eda_analyze_image: "调用专用视觉模型分析原理图/芯片手册页面",
  web_search: "多源联网调研与网页抓取",
  update_plan: "更新项目计划 (plan.yaml + plan.md)",
  subsession: "子会话派发与门禁验收",
  ask_user: "请求用户决策",
  // 扩展侧 label 按角色动态（orchestrator / selection / audit / script），前端无法判定角色，给通用名
  submit_artifact: "提交模块产物或审计报告",
  eda_pcb_overview: "读取 PCB 窗口与板级概览（只读）",
  eda_pcb_handoff_scan: "扫描原理图契约与 PCB 网表以生成交接档案（S4）",
  eda_pcb_save_brief: "校验并落盘 PCB 交接契约 (pcb-brief.yaml + .md)",
  eda_pcb_inspect_selection: "读取当前 PCB 局部选区快照与 Micro/Micro-Judge 体检（只读）",
  eda_pcb_trial_edit: "沙盒试排单步或组合姿态并对比指标 Diff（零写板）",
  eda_pcb_preview_copper: "M4b 同层可核验铜线只读预览",
  eda_pcb_voxel_map: "3D 体素语义字符矩阵查看（多铜层）",
  eda_pcb_voxel_plan: "3D 网格摆件微调与布线走廊/过孔规划",
  eda_pcb_export_module_digest: "导出 P2 → P3 压缩模块交接摘要",
  eda_pcb_constraints: "读写工程持久化 PCB 约束 (pcb-constraints.yaml)",
  eda_pcb_set_board_outline: "绘制或替换 PCB 矩形/圆角/倒角板框（边框层 Layer 11）",
  eda_pcb_topology_matrix: "计算模块间耦合矩阵、电源树与宏观交叉热点（P1）",
  eda_pcb_load_module_digests: "打包加载 P2 压缩模块边界摘要（P3）",
  eda_pcb_floorplan_preview: "几何核验整板分区与主件宏观落位预览（P1）",
  eda_pcb_save_floorplan: "校验并落盘整板布局规划契约 (pcb-floorplan.yaml + .md)",
  eda_pcb_trunk_route_preview: "基于压缩模块摘要规划跨模组主干信号与电源干线（P3 只读）",
  eda_pcb_full_audit: "执行全板 DRC/DFM、跨 SCH/PCB 与信号完整性终审体检（P4）",
  eda_pcb_floorplan_draft: "生成 V4 宏观布局先验草案与互斥工单 (Macro + Rust Legalize)",
  eda_pcb_workorder_reconcile: "1 秒确定性位号/网表与互斥工单分区对账",
  eda_pcb_gate: "查询与推进 V4 PCB 阶段门禁与互斥工单状态机",
  eda_pcb_ticket_context: "读取当前 P2 绑定工单疆界与预览票据上下文",
  eda_pcb_passive_array_plan: "2B 无源链与多通道对称阵列确定性流向排布器",
  eda_pcb_block_build: "局部异形成块或单块重塑（ModuleBlock）",
  eda_pcb_block_pack: "宏观异形搭积木拼板（Macro + 非矩形沙箱色块图）",
  eda_pcb_patch: "沙箱终审对照 / 原子落盘 / 实板 DRC 与导出（pcb_review 专属闸门）",
  eda_pcb_tool_search: "检索 PCB 脚本工具库索引（L1 渐进）",
  eda_pcb_tool_spec: "读取 PCB 脚本工具库调用契约与参数 Schema（L2）",
  eda_pcb_tool_run: "统一执行器（PCB 脚本工具库 / 沙盒脚本 / 全量 CLI 查文档与脚本）",
  eda_pcb_tool_save: "校验并沉淀可复用沙盒/CLI 脚本入 PCB 脚本工具库",
};

/** 返回中文工具名；未收录（内置工具如 read/bash 等）返回 undefined，调用方回退到英文原名。 */
export function toolLabelZh(name: string): string | undefined {
  return TOOL_LABEL_ZH[name];
}
