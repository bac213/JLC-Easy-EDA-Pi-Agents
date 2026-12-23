import fs from "node:fs";
import { describe, expect, test } from "bun:test";
import { buildRoleSpawnConfig } from "@/lib/pi/roles";

describe("buildRoleSpawnConfig worktree & audit capabilities", () => {
  test("injects EDA_TARGET_PAGE for bound script sessions", () => {
    const cfg = buildRoleSpawnConfig("script", process.cwd(), "sess-1", "P2_Breath_Osc");
    expect(cfg.extraEnv.EDA_AGENT_ROLE).toBe("script");
    expect(cfg.extraEnv.EDA_SESSION_ID).toBe("sess-1");
    expect(cfg.extraEnv.EDA_TARGET_PAGE).toBe("P2_Breath_Osc");
  });

  test("omits EDA_TARGET_PAGE when unbound", () => {
    const cfg = buildRoleSpawnConfig("script", process.cwd(), "sess-2", null);
    expect(cfg.extraEnv.EDA_TARGET_PAGE).toBeUndefined();
  });

  test("audit role allowlist includes eda_sch_connect and eda_sch_edit for direct re-routing, without eda_sch_place", () => {
    const cfg = buildRoleSpawnConfig("audit", process.cwd(), "sess-3");
    const toolsIdx = cfg.extraCliArgs.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThanOrEqual(0);
    const toolsArg = cfg.extraCliArgs[toolsIdx + 1] ?? "";
    expect(toolsArg).toContain("eda_sch_tidy");
    expect(toolsArg).toContain("eda_sch_connect");
    expect(toolsArg).toContain("eda_sch_edit");
    expect(toolsArg).not.toContain("eda_sch_place");
    expect(toolsArg).not.toContain("eda_mutate");
  });

  test("omits legacy --skill for all roles and restricts record_design_lesson to reviewer/coordinator roles", () => {
    for (const role of ["orchestrator", "selection", "script", "audit"] as const) {
      const cfg = buildRoleSpawnConfig(role, process.cwd(), `sess-${role}`);
      expect(cfg.extraCliArgs).not.toContain("--skill");
      expect(cfg.extraCliArgs).toContain("--no-skills");
      const toolsIdx = cfg.extraCliArgs.indexOf("--tools");
      expect(toolsIdx).toBeGreaterThanOrEqual(0);
      const toolsArg = cfg.extraCliArgs[toolsIdx + 1] ?? "";
      expect(toolsArg).toContain("search_design_lessons");
      if (role === "orchestrator" || role === "audit") {
        expect(toolsArg).toContain("record_design_lesson");
      } else {
        expect(toolsArg).not.toContain("record_design_lesson");
      }
    }

    const orchTools = buildRoleSpawnConfig("orchestrator", process.cwd(), "s-o").extraCliArgs;
    const orchArg = orchTools[orchTools.indexOf("--tools") + 1] ?? "";
    expect(orchArg).toContain("query_parts_catalog");
    expect(orchArg).not.toContain("eda_render_schematic");
    expect(orchArg).not.toContain("eda_sch_audit");

    const selTools = buildRoleSpawnConfig("selection", process.cwd(), "s-s").extraCliArgs;
    const selArg = selTools[selTools.indexOf("--tools") + 1] ?? "";
    expect(selArg).toContain("query_parts_catalog");
    expect(selArg).not.toContain("eda_render_schematic");
    expect(selArg).not.toContain("eda_drc_check");
  });

  test("4 official PCB roles enforce least-privilege eda_pcb_* allowlists with zero direct board write", () => {
    for (const role of ["pcb_handoff", "pcb_floorplan", "pcb_layout", "pcb_review"] as const) {
      const cfg = buildRoleSpawnConfig(role, process.cwd(), `sess-${role}`);
      expect(cfg.extraEnv.EDA_AGENT_ROLE).toBe(role);
      expect(cfg.extraCliArgs).toContain("--no-mcp");
      const toolsIdx = cfg.extraCliArgs.indexOf("--tools");
      expect(toolsIdx).toBeGreaterThanOrEqual(0);
      const toolsArg = cfg.extraCliArgs[toolsIdx + 1] ?? "";
      expect(toolsArg).toContain("eda_pcb_overview");
      expect(toolsArg).toContain("eda_pcb_handoff_scan");
      expect(toolsArg).not.toContain("eda_sch_place");
      expect(toolsArg).not.toContain("eda_sch_edit");
      expect(toolsArg).not.toContain("eda_mutate");
      if (role === "pcb_handoff") {
        expect(toolsArg).toContain("eda_pcb_save_brief");
        expect(toolsArg).toContain("eda_render_schematic");
        expect(toolsArg).not.toContain("eda_pcb_trial_edit");
      } else {
        expect(toolsArg).not.toContain("eda_pcb_save_brief");
      }
      if (role === "pcb_floorplan") {
        expect(toolsArg).toContain("eda_pcb_topology_matrix");
        expect(toolsArg).toContain("eda_pcb_floorplan_preview");
        expect(toolsArg).toContain("eda_pcb_save_floorplan");
        expect(toolsArg).toContain("eda_pcb_load_module_digests");
        expect(toolsArg).toContain("eda_pcb_trunk_route_preview");
      } else {
        expect(toolsArg).not.toContain("eda_pcb_save_floorplan");
        expect(toolsArg).not.toContain("eda_pcb_trunk_route_preview");
      }
      if (role === "pcb_layout") {
        expect(toolsArg).toContain("eda_render_schematic");
        expect(toolsArg).toContain("eda_pcb_inspect_selection");
        expect(toolsArg).toContain("eda_pcb_trial_edit");
        expect(toolsArg).toContain("eda_pcb_preview_copper");
        expect(toolsArg).toContain("eda_pcb_voxel_map");
        expect(toolsArg).toContain("eda_pcb_voxel_plan");
        expect(toolsArg).toContain("eda_pcb_constraints");
        expect(toolsArg).toContain("eda_pcb_export_module_digest");
      } else {
        expect(toolsArg).not.toContain("eda_pcb_trial_edit");
        expect(toolsArg).not.toContain("eda_pcb_voxel_plan");
        expect(toolsArg).not.toContain("eda_pcb_export_module_digest");
      }
      if (role === "pcb_review") {
        expect(toolsArg).toContain("eda_render_schematic");
        expect(toolsArg).toContain("eda_pcb_full_audit");
        expect(toolsArg).toContain("eda_pcb_voxel_map");
        expect(toolsArg).toContain("eda_pcb_load_module_digests");
      } else {
        expect(toolsArg).not.toContain("eda_pcb_full_audit");
      }
    }
    // Legacy placeholder role ids map seamlessly onto the official 4 PCB roles
    expect(buildRoleSpawnConfig("pcb_orchestrator", process.cwd(), "s-legacy-1").extraEnv.EDA_AGENT_ROLE).toBe("pcb_floorplan");
    expect(buildRoleSpawnConfig("pcb_route", process.cwd(), "s-legacy-2").extraEnv.EDA_AGENT_ROLE).toBe("pcb_layout");

    // In monorepo checkouts, pcb_layout must ALWAYS resolve live eda-tools (with eda_pcb_inspect_selection)
    // and pcb-layout.md even if release/agent/pi-home has stale assets.
    const layoutCfg = buildRoleSpawnConfig("pcb_layout", process.cwd(), "s-live-assets");
    const extIdx = layoutCfg.extraCliArgs.indexOf("--extension");
    const promptIdx = layoutCfg.extraCliArgs.indexOf("--system-prompt");
    expect(extIdx).toBeGreaterThanOrEqual(0);
    expect(promptIdx).toBeGreaterThanOrEqual(0);
    const extFile = layoutCfg.extraCliArgs[extIdx + 1] ?? "";
    const promptFile = layoutCfg.extraCliArgs[promptIdx + 1] ?? "";
    expect(fs.existsSync(extFile)).toBe(true);
    expect(fs.existsSync(promptFile)).toBe(true);
    expect(fs.readFileSync(extFile, "utf8")).toContain("eda_pcb_inspect_selection");
    expect(promptFile.replace(/\\/g, "/")).toMatch(/prompts\/pcb-layout\.md$/);
  });
});
