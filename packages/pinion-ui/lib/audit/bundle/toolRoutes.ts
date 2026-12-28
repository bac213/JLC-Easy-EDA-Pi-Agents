// ============================================================================
// 3. Tool-to-Endpoint Fallback Mapping (for legacy pre-ledger Pi transcripts)
// ============================================================================

interface FallbackToolRoute {
  method: "POST" | "GET" | "PATCH" | "DELETE";
  endpoint: string;
  kind: "mutate" | "verify_gate";
  category: string;
  replayable: boolean;
  skipReason?: string;
}

export function mapPiToolToReplayRoute(
  toolName: string,
  args: Record<string, unknown>,
): FallbackToolRoute | null {
  switch (toolName) {
    case "eda_sch_place":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/place",
        kind: args.block_action === "sandbox" ? "verify_gate" : "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_connect":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/connect",
        kind: "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_edit":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/edit",
        kind: "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_tidy":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/tidy",
        kind: args.dry_run === true || args.preview_only === true ? "verify_gate" : "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_drc_check":
      return {
        method: "POST",
        endpoint: "/api/eda/drc",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_sch_audit":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/audit",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_sch_electrical_verify":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/electrical-verify",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_lib_build_device":
    case "eda_lib_build_symbol":
    case "eda_lib_build_footprint":
      return {
        method: "POST",
        endpoint: `/api/eda/lib/${toolName.replace("eda_lib_", "").replace(/_/g, "-")}`,
        kind: "mutate",
        category: "lib_build",
        replayable: true,
      };
    case "eda_pcb_block_build":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/block-build",
        kind: "verify_gate",
        category: "pcb_sandbox",
        replayable: true,
      };
    case "eda_pcb_block_pack":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/block-pack",
        kind: "verify_gate",
        category: "pcb_sandbox",
        replayable: true,
      };
    case "eda_pcb_patch": {
      const act = typeof args.action === "string" ? args.action : "";
      const isMut = act === "apply" || act === "undo";
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/patch",
        kind: isMut ? "mutate" : "verify_gate",
        category: isMut ? "pcb_land" : "pcb_verify",
        replayable: true,
      };
    }
    case "eda_pcb_tool_run": {
      const isMut =
        args.apply === true ||
        args.mode === "cli_script" ||
        args.tool_id === "cli.import_changes";
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/tools/run",
        kind: isMut ? "mutate" : "verify_gate",
        category: "pcb_micro",
        replayable: true,
      };
    }
    case "eda_pcb_constraints":
      if (args.action === "read") return null;
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/constraints",
        kind: "mutate",
        category: "pcb_micro",
        replayable: true,
      };
    case "eda_pcb_dfm_check":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/dfm",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "eda_pcb_simulate":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/simulate",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "eda_pcb_full_audit":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/audit",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "submit_artifact":
      return {
        method: "POST",
        endpoint: "/api/workflow/artifact",
        kind: "mutate",
        category: "workflow",
        replayable: true,
      };
    case "save_plan":
    case "update_plan":
      return {
        method: "POST",
        endpoint: "/api/workflow/plan",
        kind: "mutate",
        category: "workflow",
        replayable: true,
      };
    default:
      return null;
  }
}
