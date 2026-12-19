import fs from "node:fs";
import path from "node:path";
import { normalizePcbRole, type AgentRole } from "@/lib/control/types";

export type { AgentRole };

export const VALID_AGENT_ROLES = new Set<AgentRole>([
  "orchestrator",
  "selection",
  "script",
  "audit",
  "general",
  "pcb_handoff",
  "pcb_floorplan",
  "pcb_layout",
  "pcb_review",
]);

export function normalizeAgentRole(raw?: string | null): AgentRole {
  const pcb = normalizePcbRole(raw);
  if (pcb) return pcb;
  const value = (raw ?? "").trim().toLowerCase() as AgentRole;
  return VALID_AGENT_ROLES.has(value) ? value : "general";
}

function promptFilenameForRole(role: AgentRole): string {
  switch (role) {
    case "pcb_handoff":
      return "pcb-handoff.md";
    case "pcb_floorplan":
      return "pcb-floorplan.md";
    case "pcb_layout":
      return "pcb-layout.md";
    case "pcb_review":
      return "pcb-review.md";
    default:
      return `${role}.md`;
  }
}

function resolvePiHomeDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function resolveMonorepoAssetsDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "..", "agent-assets"),
    path.resolve(process.cwd(), "packages", "agent-assets"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "extensions", "eda-tools", "index.ts"))) {
      return dir;
    }
  }
  return null;
}

/**
 * Resolve a managed role asset (`extensions/eda-tools/index.ts`, `prompts/<role>.md`).
 * In monorepo checkouts, prefer live `packages/agent-assets` over a potentially stale
 * `release/agent/pi-home` mirror; in standalone/packaged installs, read directly from `piHome`.
 */
export function resolveRoleAssetPath(piHome: string, ...relSegments: string[]): string {
  const piCandidate = path.join(/*turbopackIgnore: true*/ piHome, ...relSegments);
  const monoDir = resolveMonorepoAssetsDir();
  if (!monoDir) return piCandidate;
  const monoCandidate = path.join(/*turbopackIgnore: true*/ monoDir, ...relSegments);
  if (!fs.existsSync(monoCandidate)) return piCandidate;
  if (!fs.existsSync(piCandidate)) return monoCandidate;
  const repoReleasePiHome = path.resolve(/*turbopackIgnore: true*/ monoDir, "..", "..", "release", "agent", "pi-home");
  if (path.resolve(piHome).toLowerCase() === repoReleasePiHome.toLowerCase()) {
    return monoCandidate;
  }
  try {
    if (fs.statSync(monoCandidate).mtimeMs > fs.statSync(piCandidate).mtimeMs) {
      return monoCandidate;
    }
  } catch {
    /* keep piCandidate */
  }
  return piCandidate;
}

function resolveRoleAssets(role: AgentRole, piHome = resolvePiHomeDir()) {
  return {
    extPath: resolveRoleAssetPath(piHome, "extensions", "eda-tools", "index.ts"),
    promptFile: role === "general" ? null : resolveRoleAssetPath(piHome, "prompts", promptFilenameForRole(role)),
  };
}

/** Track the files loaded into the child, including the extension's local imports. */
export function roleAssetRevision(role: AgentRole): string {
  const { extPath, promptFile } = resolveRoleAssets(role);
  const extensionDir = path.dirname(extPath);
  const files = new Set([extPath]);
  if (promptFile) files.add(promptFile);
  try {
    for (const entry of fs.readdirSync(extensionDir, { recursive: true })) {
      files.add(path.join(extensionDir, entry));
    }
  } catch {
    // The extension may not have been installed yet. Its presence is checked below.
  }
  return JSON.stringify([...files].sort().map((file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return [file, stat?.mtimeMs, stat?.ctimeMs, stat?.size];
  }));
}

export interface EnabledToolFlags {
  visionEnabled: boolean;
  ocrEnabled: boolean;
  memoryEnabled: boolean;
}

export function readEnabledToolFlags(piHome = resolvePiHomeDir()): EnabledToolFlags {
  try {
    const cfgPath = path.join(piHome, "tools-config.json");
    if (!fs.existsSync(cfgPath)) {
      return { visionEnabled: false, ocrEnabled: false, memoryEnabled: true };
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
      vision?: { enabled?: unknown };
      ocr?: { enabled?: unknown };
      memory?: { enabled?: unknown };
    };
    return {
      visionEnabled: raw?.vision?.enabled === true,
      ocrEnabled: raw?.ocr?.enabled === true,
      memoryEnabled: raw?.memory?.enabled !== false,
    };
  } catch {
    return { visionEnabled: false, ocrEnabled: false, memoryEnabled: true };
  }
}

function readEdaProjectContext(cwd: string): string | null {
  try {
    const metaPath = path.join(cwd, ".eda-project.json");
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name : "";
    const uuid = typeof raw.uuid === "string" ? raw.uuid : "";
    if (!name && !uuid) return null;
    return [
      "当前绑定的嘉立创 EDA 工程上下文：",
      name ? `- 工程名称：${name}` : "",
      uuid ? `- 工程 UUID：${uuid}` : "",
      `- 本地影子目录：${cwd.replace(/\\/g, "/")}`,
      "- 项目规划与模块产物均落在 `.eda-agent/` 目录下。",
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return null;
  }
}

export interface RoleSpawnConfig {
  extraCliArgs: string[];
  extraEnv: Record<string, string>;
}

export interface RoleSpawnOptions {
  identityToken?: string | null;
  moduleId?: string | null;
  dispatchEpoch?: number | null;
}

export function buildRoleSpawnConfig(
  roleInput: string | null | undefined,
  cwd: string,
  sessionId?: string | null,
  targetPage?: string | null,
  options?: RoleSpawnOptions,
): RoleSpawnConfig {
  const role = normalizeAgentRole(roleInput);
  const piHome = resolvePiHomeDir();
  const { extPath, promptFile } = resolveRoleAssets(role, piHome);
  const daemonUrl = process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620";
  const pinionUrl = process.env.PINION_UI_URL?.trim() || "http://127.0.0.1:49630";
  const boundPage = (targetPage ?? "").trim();
  const identityToken = (options?.identityToken ?? "").trim();
  const moduleId = (options?.moduleId ?? "").trim();
  const dispatchEpoch =
    typeof options?.dispatchEpoch === "number" &&
    Number.isFinite(options.dispatchEpoch) &&
    options.dispatchEpoch > 0
      ? String(Math.floor(options.dispatchEpoch))
      : "";
  const toolsConfigPath = path.join(piHome, "tools-config.json");
  const toolFlags = readEnabledToolFlags(piHome);

  const extraEnv: Record<string, string> = {
    EDA_AGENT_ROLE: role,
    EDA_DAEMON_URL: daemonUrl,
    PINION_UI_URL: pinionUrl,
    EDA_TOOLS_CONFIG_PATH: toolsConfigPath,
    EDA_ASK_USER_BATCH: "1",
    // CRITICAL SECURITY: Neutralize inherited control-plane secret on any env merge;
    // rpc-client.ts & cleanPiEnv() additionally delete this key from child env.
    EDA_CONTROL_SECRET: "",
    ...(sessionId ? { EDA_SESSION_ID: sessionId } : {}),
    ...(boundPage ? { EDA_TARGET_PAGE: boundPage } : {}),
    ...(identityToken ? { EDA_IDENTITY_TOKEN: identityToken } : {}),
    ...(moduleId ? { EDA_MODULE_ID: moduleId } : {}),
    ...(dispatchEpoch ? { EDA_DISPATCH_EPOCH: dispatchEpoch } : {}),
  };

  if (role === "general") {
    const args: string[] = [];
    if (fs.existsSync(extPath)) {
      args.push("--extension", extPath);
    }
    const projCtx = readEdaProjectContext(cwd);
    if (projCtx) {
      args.push("--append-system-prompt", projCtx);
    }
    return { extraCliArgs: args, extraEnv };
  }

  const args: string[] = [
    "--no-context-files",
    "--no-skills",
    "--no-extensions",
    "--no-prompt-templates",
  ];

  if (promptFile && fs.existsSync(promptFile)) {
    args.push("--system-prompt", promptFile);
  }
  if (fs.existsSync(extPath)) {
    args.push("--extension", extPath);
  }

  const fullReadToolsList = [
    "eda_project_overview",
    "eda_schematic_summary",
    "eda_netlist_query",
    "eda_component_pins",
    "eda_drc_check",
    "eda_render_schematic",
    ...(toolFlags.visionEnabled ? ["eda_analyze_image"] : []),
    "eda_query",
  ];
  const EDA_READ_TOOLS = fullReadToolsList.join(",");
  const ORCHESTRATOR_READ_TOOLS = "eda_project_overview,eda_schematic_summary,eda_netlist_query,eda_query";
  const SELECTION_READ_TOOLS = "eda_project_overview,eda_schematic_summary,eda_netlist_query";
  const KNOWLEDGE_LESSON_TOOLS = "search_design_lessons,record_design_lesson";

  // Strict per-role V4 tool allowlist + MCP isolation (unified lessons/ replaces legacy --skill)
  if (role === "orchestrator") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        ORCHESTRATOR_READ_TOOLS,
        "query_parts_catalog",
        "search_design_schemes",
        "search_subcircuits",
        "search_parts",
        KNOWLEDGE_LESSON_TOOLS,
        "record_lesson_feedback",
        ...(toolFlags.memoryEnabled ? ["search_parts_memory"] : []),
        "web_search",
        "update_plan",
        "subsession",
        "eda_pcb_gate",
        "submit_artifact",
        "ask_user",
      ].join(","),
    );
  } else if (role === "selection") {
    // Enable built-in MCP loader + @sylphx/pdf-reader-mcp ONLY for selection role
    args.push("--extension", "builtin:mcp");
    const selectionExtra = [
      "query_parts_catalog",
      "search_design_schemes",
      "search_parts",
      "search_subcircuits",
      "instantiate_subcircuit",
      "record_datasheet_fact",
      "eda_sch_electrical_verify",
      "search_design_lessons",
      "record_design_lesson",
      "fetch_datasheet",
      ...(toolFlags.memoryEnabled ? ["search_parts_memory"] : []),
      ...(toolFlags.ocrEnabled ? ["ocr_datasheet_pages"] : []),
      "web_search",
      "submit_artifact",
      "ask_user",
      "mcp__pdf_reader__*",
    ].join(",");
    args.push(
      "--tools",
      `read,eda_agent_whoami,${SELECTION_READ_TOOLS},${selectionExtra}`,
    );
  } else if (role === "script") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      `read,eda_agent_whoami,${EDA_READ_TOOLS},${KNOWLEDGE_LESSON_TOOLS},eda_sch_audit,eda_sch_tidy,eda_sch_place,eda_sch_connect,eda_sch_edit,eda_mutate,submit_artifact,ask_user`,
    );
  } else if (role === "audit") {
    // S4 unified SCH final audit + PCB handoff officer (no eda_sch_place / no eda_mutate)
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        EDA_READ_TOOLS,
        "search_design_schemes",
        "search_subcircuits",
        ...(toolFlags.memoryEnabled ? ["search_parts_memory"] : []),
        KNOWLEDGE_LESSON_TOOLS,
        "record_lesson_feedback",
        "eda_sch_audit",
        "eda_sch_electrical_verify",
        "eda_sch_tidy",
        "eda_sch_connect",
        "eda_sch_edit",
        "eda_pcb_overview",
        "eda_pcb_handoff_scan",
        "eda_pcb_save_brief",
        "eda_pcb_constraints",
        "eda_pcb_workorder_reconcile",
        "eda_pcb_gate",
        "submit_artifact",
        "ask_user",
      ].join(","),
    );
  } else if (role === "pcb_handoff") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        "eda_project_overview",
        "eda_schematic_summary",
        "eda_netlist_query",
        "eda_component_pins",
        "eda_render_schematic",
        "eda_query",
        "search_design_schemes",
        "search_subcircuits",
        "eda_pcb_overview",
        "eda_pcb_handoff_scan",
        "eda_pcb_save_brief",
        "eda_pcb_constraints",
        "eda_pcb_workorder_reconcile",
        "eda_pcb_gate",
        KNOWLEDGE_LESSON_TOOLS,
        ...(toolFlags.visionEnabled ? ["eda_analyze_image"] : []),
        ...(toolFlags.memoryEnabled ? ["search_parts_memory"] : []),
        "ask_user",
      ].join(","),
    );
  } else if (role === "pcb_floorplan") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        "eda_project_overview",
        "eda_schematic_summary",
        "eda_netlist_query",
        "eda_query",
        "eda_pcb_overview",
        "eda_pcb_handoff_scan",
        "eda_pcb_constraints",
        "eda_pcb_topology_matrix",
        "eda_pcb_floorplan_draft",
        "eda_pcb_floorplan_preview",
        "eda_pcb_save_floorplan",
        "eda_pcb_workorder_reconcile",
        "eda_pcb_load_module_digests",
        "eda_pcb_trunk_route_preview",
        "eda_pcb_gate",
        KNOWLEDGE_LESSON_TOOLS,
        "ask_user",
      ].join(","),
    );
  } else if (role === "pcb_layout") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        "eda_project_overview",
        "eda_schematic_summary",
        "eda_netlist_query",
        "eda_component_pins",
        "eda_render_schematic",
        "eda_query",
        "eda_pcb_overview",
        "eda_pcb_handoff_scan",
        "eda_pcb_ticket_context",
        "eda_pcb_inspect_selection",
        "eda_pcb_passive_array_plan",
        "eda_pcb_trial_edit",
        "eda_pcb_preview_copper",
        "eda_pcb_voxel_map",
        "eda_pcb_voxel_plan",
        "eda_pcb_constraints",
        "eda_pcb_export_module_digest",
        "eda_pcb_gate",
        KNOWLEDGE_LESSON_TOOLS,
        ...(toolFlags.visionEnabled ? ["eda_analyze_image"] : []),
        "ask_user",
      ].join(","),
    );
  } else if (role === "pcb_review") {
    args.push("--no-mcp");
    args.push(
      "--tools",
      [
        "read",
        "eda_agent_whoami",
        "eda_project_overview",
        "eda_schematic_summary",
        "eda_netlist_query",
        "eda_component_pins",
        "eda_render_schematic",
        "eda_drc_check",
        "eda_query",
        "eda_pcb_overview",
        "eda_pcb_handoff_scan",
        "eda_pcb_inspect_selection",
        "eda_pcb_voxel_map",
        "eda_pcb_constraints",
        "eda_pcb_topology_matrix",
        "eda_pcb_load_module_digests",
        "eda_pcb_full_audit",
        "eda_pcb_gate",
        KNOWLEDGE_LESSON_TOOLS,
        "record_lesson_feedback",
        ...(toolFlags.visionEnabled ? ["eda_analyze_image"] : []),
        "ask_user",
      ].join(","),
    );
  }

  const projCtx = readEdaProjectContext(cwd);
  if (projCtx) {
    args.push("--append-system-prompt", projCtx);
  }

  return { extraCliArgs: args, extraEnv };
}
