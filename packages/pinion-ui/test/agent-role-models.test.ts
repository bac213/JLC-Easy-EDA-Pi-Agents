import { describe, expect, test } from "bun:test";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import {
  applyAgentRoleModelPreset,
  deleteAgentRoleModelPreset,
  readAgentRoleModelPresetsStore,
  readAgentRoleModels,
  resolveSessionModelForRole,
  saveAgentRoleModelPreset,
  writeAgentRoleModelPresetsStore,
  writeAgentRoleModels,
} from "@/lib/control/agentRoleModels";
import { eq } from "drizzle-orm";

describe("agent role default models", () => {
  test("persists role defaults and resolves priority: explicit > role default > parent > null", async () => {
    const db = await getDb();
    const prev = readAgentRoleModels(db);
    const parentId = `test-parent-${Date.now()}`;

    try {
      db.insert(sessionsTable)
        .values({
          id: parentId,
          name: "Test Parent",
          cwd: process.cwd(),
          agentRole: "orchestrator",
          provider: "deepseek",
          modelId: "deepseek-reasoner",
          thinkingLevel: "high",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();

      const saved = writeAgentRoleModels(db, {
        orchestrator: { provider: "deepseek", modelId: "deepseek-reasoner", thinkingLevel: "high" },
        selection: { provider: "minimax-cn-coding-plan", modelId: "MiniMax-M4", thinkingLevel: "medium" },
        audit: { provider: "google", modelId: "gemini-2.5-pro", thinkingLevel: "high" },
      });
      expect(saved.selection?.modelId).toBe("MiniMax-M4");
      expect(saved.audit?.modelId).toBe("gemini-2.5-pro");
      expect(readAgentRoleModels(db).orchestrator?.provider).toBe("deepseek");

      // Audit role default resolves cleanly
      const aud = resolveSessionModelForRole(db, "audit", {}, parentId);
      expect(aud).toEqual({
        provider: "google",
        modelId: "gemini-2.5-pro",
        thinkingLevel: "high",
      });

      // 1. Role default wins over parent session when explicit is omitted
      const sel = resolveSessionModelForRole(db, "selection", {}, parentId);
      expect(sel).toEqual({
        provider: "minimax-cn-coding-plan",
        modelId: "MiniMax-M4",
        thinkingLevel: "medium",
      });

      // 2. Parent session is inherited when role has no configured default (script)
      const scr = resolveSessionModelForRole(db, "script", {}, parentId);
      expect(scr).toEqual({
        provider: "deepseek",
        modelId: "deepseek-reasoner",
        thinkingLevel: "high",
      });

      // 3. Explicit model overrides both role default and parent
      const exp = resolveSessionModelForRole(
        db,
        "selection",
        { provider: "openai", model: "gpt-5", thinkingLevel: "low" },
        parentId,
      );
      expect(exp).toEqual({
        provider: "openai",
        modelId: "gpt-5",
        thinkingLevel: "low",
      });

      // 4. Root session with unconfigured role falls back to null (Pi global default)
      const gen = resolveSessionModelForRole(db, "general", {}, null);
      expect(gen).toEqual({
        provider: null,
        modelId: null,
        thinkingLevel: null,
      });
    } finally {
      db.delete(sessionsTable).where(eq(sessionsTable.id, parentId)).run();
      writeAgentRoleModels(db, prev);
    }
  });

  test("saves, applies, and deletes multiple named role model presets", async () => {
    const db = await getDb();
    const prevModels = readAgentRoleModels(db);
    const prevPresets = readAgentRoleModelPresetsStore(db);

    try {
      const p1 = saveAgentRoleModelPreset(db, {
        name: "Mistral Vision",
        roleModels: {
          script: { provider: "mistral", modelId: "mistral-large-4", thinkingLevel: "low" },
          audit: { provider: "mistral", modelId: "mistral-large-4", thinkingLevel: "high" },
        },
      });
      expect(p1.store.activePresetId).toBe(p1.preset.id);

      const p2 = saveAgentRoleModelPreset(db, {
        name: "GLM Budget",
        roleModels: {
          selection: { provider: "zai", modelId: "glm-5.1", thinkingLevel: "high" },
        },
      });
      expect(p2.store.presets.length).toBeGreaterThanOrEqual(2);
      expect(readAgentRoleModels(db).selection?.modelId).toBe("glm-5.1");

      const applied = applyAgentRoleModelPreset(db, p1.preset.id);
      expect(applied?.roleModels.script?.modelId).toBe("mistral-large-4");
      expect(readAgentRoleModels(db).audit?.modelId).toBe("mistral-large-4");

      const afterDelete = deleteAgentRoleModelPreset(db, p1.preset.id);
      expect(afterDelete.activePresetId).toBeNull();
      expect(afterDelete.presets.some((p) => p.id === p1.preset.id)).toBe(false);
    } finally {
      writeAgentRoleModels(db, prevModels);
      writeAgentRoleModelPresetsStore(db, prevPresets);
    }
  });

  test("persists dedicated PCB role models independently from SCH script", async () => {
    const db = await getDb();
    const prev = readAgentRoleModels(db);
    try {
      const saved = writeAgentRoleModels(db, {
        script: { provider: "openai", modelId: "gpt-sch", thinkingLevel: "low" },
        pcb_handoff: { provider: "anthropic", modelId: "claude-sonnet", thinkingLevel: "medium" },
        pcb_floorplan: { provider: "deepseek", modelId: "deepseek-reasoner", thinkingLevel: "high" },
        pcb_layout: { provider: "google", modelId: "gemini-2.5-pro", thinkingLevel: "high" },
        pcb_review: { provider: "google", modelId: "gemini-2.5-pro", thinkingLevel: "xhigh" },
      });
      expect(saved.pcb_handoff?.modelId).toBe("claude-sonnet");
      expect(saved.pcb_floorplan?.modelId).toBe("deepseek-reasoner");
      expect(saved.pcb_layout?.modelId).toBe("gemini-2.5-pro");
      expect(saved.pcb_review?.thinkingLevel).toBe("xhigh");

      const reloaded = readAgentRoleModels(db);
      expect(reloaded.pcb_layout?.modelId).toBe("gemini-2.5-pro");
      expect(reloaded.script?.modelId).toBe("gpt-sch");

      // Unconfigured PCB role does NOT inherit SCH script
      writeAgentRoleModels(db, {
        script: { provider: "openai", modelId: "gpt-sch", thinkingLevel: "low" },
      });
      expect(resolveSessionModelForRole(db, "pcb_layout", {}, null)).toEqual({
        provider: null,
        modelId: null,
        thinkingLevel: null,
      });
    } finally {
      writeAgentRoleModels(db, prev);
    }
  });
});
