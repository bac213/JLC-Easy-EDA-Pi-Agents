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
});
