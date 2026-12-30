import { describe, expect, test } from "bun:test";
import { buildRoleSpawnConfig, type AgentRole } from "@/lib/pi/roles";

describe("v30 role tool allowlists (ls alongside read)", () => {
  test("all specialized roles expose ls alongside read", () => {
    const roles: AgentRole[] = [
      "orchestrator",
      "selection",
      "library",
      "script",
      "audit",
      "pcb_handoff",
      "pcb_floorplan",
      "pcb_layout",
      "pcb_review",
      "pcb_silkscreen",
    ];
    for (const role of roles) {
      const cfg = buildRoleSpawnConfig(role, process.cwd(), `test-ls-${role}`);
      const idx = cfg.extraCliArgs.indexOf("--tools");
      expect(idx).toBeGreaterThanOrEqual(0);
      const list = (cfg.extraCliArgs[idx + 1] ?? "").split(",").map((s) => s.trim());
      expect(list).toContain("read");
      expect(list).toContain("ls");
    }
  });
});
