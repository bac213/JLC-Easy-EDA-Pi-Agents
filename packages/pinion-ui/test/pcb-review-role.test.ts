import { describe, expect, test } from "bun:test";
import { buildRoleSpawnConfig } from "@/lib/pi/roles";
import { TOOL_LABEL_ZH } from "@/lib/tool-labels";

function extractRoleTools(role: "pcb_floorplan" | "pcb_layout" | "pcb_review"): string[] {
  const cfg = buildRoleSpawnConfig(role, process.cwd(), `sess-${role}-test`);
  const toolsIdx = cfg.extraCliArgs.indexOf("--tools");
  expect(toolsIdx).toBeGreaterThanOrEqual(0);
  return cfg.extraCliArgs[toolsIdx + 1]!.split(",");
}

describe("purified 3-role PCB architecture in Pinion UI", () => {
  test("pcb_review includes DFM + post-layout simulation and excludes eda_pcb_tool_save", () => {
    const reviewTools = extractRoleTools("pcb_review");

    expect(reviewTools).toContain("eda_pcb_patch");
    expect(reviewTools).toContain("eda_pcb_dfm_check");
    expect(reviewTools).toContain("eda_pcb_simulate");
    expect(reviewTools).toContain("eda_pcb_tool_search");
    expect(reviewTools).toContain("eda_pcb_tool_spec");
    expect(reviewTools).toContain("eda_pcb_tool_run");
    expect(reviewTools).toContain("eda_pcb_overview");
    expect(reviewTools).toContain("eda_pcb_constraints");
    expect(reviewTools).toContain("eda_schematic_summary");
    expect(reviewTools).toContain("eda_netlist_query");
    expect(reviewTools).toContain("eda_component_pins");
    expect(reviewTools).toContain("eda_drc_check");
    expect(reviewTools).toContain("search_design_lessons");
    expect(reviewTools).toContain("record_design_lesson");
    expect(reviewTools).toContain("record_lesson_feedback");
    expect(reviewTools).toContain("ask_user");

    // Purified signoff boundary: zero script-saving micro-ops or macro packing
    expect(reviewTools).not.toContain("eda_pcb_tool_save");
    expect(reviewTools).not.toContain("eda_pcb_block_build");
    expect(reviewTools).not.toContain("eda_pcb_block_pack");
  });

  test("pcb_floorplan retains routing/micro-op script execution & saving tools", () => {
    const floorplanTools = extractRoleTools("pcb_floorplan");

    expect(floorplanTools).toContain("eda_pcb_set_board_outline");
    expect(floorplanTools).toContain("eda_pcb_block_build");
    expect(floorplanTools).toContain("eda_pcb_block_pack");
    expect(floorplanTools).toContain("eda_pcb_tool_search");
    expect(floorplanTools).toContain("eda_pcb_tool_spec");
    expect(floorplanTools).toContain("eda_pcb_tool_run");
    expect(floorplanTools).toContain("eda_pcb_tool_save");
    expect(floorplanTools).toContain("subsession");
    expect(floorplanTools).not.toContain("eda_pcb_patch");
  });

  test("exposes Chinese tool labels for eda_pcb_dfm_check and eda_pcb_simulate", () => {
    expect(TOOL_LABEL_ZH.eda_pcb_dfm_check).toBeTruthy();
    expect(TOOL_LABEL_ZH.eda_pcb_simulate).toBeTruthy();
  });
});
