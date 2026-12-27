import { describe, expect, test } from "bun:test";
import { buildRoleSpawnConfig, normalizeAgentRole, VALID_AGENT_ROLES } from "@/lib/pi/roles";
import { ALL_AGENT_ROLES, sanitizeRoleModelsMap } from "@/lib/control/agentRoleModels";
import { DEFAULT_COT_INJECTION_BY_ROLE } from "@/lib/control/types";
import { buildParentWakeupPrompt } from "@/lib/eda/subsessionCallback";
import { TOOL_LABEL_ZH } from "@/lib/tool-labels";

describe("S2.5 library role wiring across Pinion UI", () => {
  test("recognizes library as a first-class SCH role with gated CoT default", () => {
    expect(VALID_AGENT_ROLES.has("library")).toBe(true);
    expect(normalizeAgentRole("library")).toBe("library");
    expect(normalizeAgentRole("LIBRARY")).toBe("library");
    expect(ALL_AGENT_ROLES.includes("library")).toBe(true);
    expect(DEFAULT_COT_INJECTION_BY_ROLE.library).toBe("gated");

    const sanitized = sanitizeRoleModelsMap({
      library: {
        provider: "google",
        modelId: "gemini-3-pro",
        thinkingLevel: "medium",
        cotInjection: "gated",
      },
    });
    expect(sanitized.library?.modelId).toBe("gemini-3-pro");
    expect(sanitized.library?.cotInjection).toBe("gated");
  });

  test("spawns library role with pdf_reader MCP, web_search, and eda_lib_* tools while isolating SCH/PCB writes", () => {
    const cfg = buildRoleSpawnConfig("library", process.cwd(), "sess-lib-1");
    expect(cfg.extraEnv.EDA_AGENT_ROLE).toBe("library");
    expect(cfg.extraCliArgs).toContain("builtin:mcp");

    const toolsIdx = cfg.extraCliArgs.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThanOrEqual(0);
    const tools = cfg.extraCliArgs[toolsIdx + 1]!.split(",");

    expect(tools).toContain("eda_lib_search_footprint");
    expect(tools).toContain("eda_lib_inspect");
    expect(tools).toContain("eda_lib_manifest");
    expect(tools).toContain("eda_lib_build_device");
    expect(tools).toContain("eda_lib_complete_module");
    expect(tools).toContain("fetch_datasheet");
    expect(tools).toContain("web_search");
    expect(tools).toContain("mcp__pdf_reader__*");
    expect(tools).toContain("ask_user");

    // Strict boundary: no schematic or PCB write tools
    expect(tools).not.toContain("eda_sch_place");
    expect(tools).not.toContain("eda_sch_connect");
    expect(tools).not.toContain("eda_mutate");
    expect(tools).not.toContain("eda_pcb_block_build");
  });

  test("parent wakeup prompt guides S1 through S2 -> S2.5 library -> S3 handoff", () => {
    const selPrompt = buildParentWakeupPrompt({
      childSessionId: "child-sel",
      parentSessionId: "parent-orch",
      taskId: "T2-oled",
      role: "selection",
      needsBuildRefs: ["M1", "U3"],
      circuitYamlPath: ".eda-agent/modules/T2-oled/circuit.yaml",
    });
    expect(selPrompt).toContain("待建库器件 (needs_build)：M1, U3");
    expect(selPrompt).toContain('role="library"');

    const libPrompt = buildParentWakeupPrompt({
      childSessionId: "child-lib",
      parentSessionId: "parent-orch",
      taskId: "T2-oled",
      role: "library",
      summary: "已建 M1 / U3 并回填 UUID",
    });
    expect(libPrompt).toContain("建库专员子会话已完成本轮处理");
    expect(libPrompt).toContain('role="script"');
  });

  test("exposes Chinese tool labels for all 5 eda_lib_* tools", () => {
    expect(TOOL_LABEL_ZH.eda_lib_search_footprint).toBeTruthy();
    expect(TOOL_LABEL_ZH.eda_lib_inspect).toBeTruthy();
    expect(TOOL_LABEL_ZH.eda_lib_manifest).toBeTruthy();
    expect(TOOL_LABEL_ZH.eda_lib_build_device).toBeTruthy();
    expect(TOOL_LABEL_ZH.eda_lib_complete_module).toBeTruthy();
  });
});
