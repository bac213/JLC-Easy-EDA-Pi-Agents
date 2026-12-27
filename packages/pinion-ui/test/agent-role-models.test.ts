import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import {
  AGENT_COT_CONFIG_FILENAME,
  COT_PREFILL_CACHE_FILENAME,
  DEFAULT_COT_INJECTION_BY_ROLE,
  applyAgentRoleModelPreset,
  clearCotPrefillCache,
  deleteAgentRoleModelPreset,
  readAgentRoleModelPresetsStore,
  readAgentRoleModels,
  readCotCircuitBreakerEnabled,
  readCotPrefillCache,
  resolveSessionModelForRole,
  sanitizeRoleModelsMap,
  saveAgentRoleModelPreset,
  syncAgentCotConfigFile,
  writeAgentRoleModelPresetsStore,
  writeAgentRoleModels,
  writeCotCircuitBreakerEnabled,
} from "@/lib/control/agentRoleModels";
import { POST as agentModelsPost, PUT as agentModelsPut } from "@/app/api/settings/agent-models/route";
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

  test("sanitizes and persists 4-level cotInjection even when model/provider/thinking are blank", async () => {
    const db = await getDb();
    const prev = readAgentRoleModels(db);
    try {
      const sanitized = sanitizeRoleModelsMap({
        orchestrator: { provider: "", modelId: "", cotInjection: "always" },
        script: { provider: "deepseek", modelId: "deepseek-reasoner", cotInjection: "prefill" },
        pcb_layout: { provider: "", modelId: "", cotInjection: "off" },
        pcb_review: { provider: "", modelId: "", cotInjection: "invalid_mode" },
        audit: { provider: "openai", modelId: "gpt-5", cotInjection: "gated" },
      });

      expect(sanitized.orchestrator).toEqual({
        provider: "",
        modelId: "",
        cotInjection: "always",
      });
      expect(sanitized.script?.cotInjection).toBe("prefill");
      expect(sanitized.pcb_layout).toEqual({
        provider: "",
        modelId: "",
        cotInjection: "off",
      });
      // Invalid cotInjection with blank provider/model/thinking is dropped cleanly
      expect(sanitized.pcb_review).toBeUndefined();
      expect(sanitized.audit?.cotInjection).toBe("gated");

      writeAgentRoleModels(db, sanitized);
      const reloaded = readAgentRoleModels(db);
      expect(reloaded.orchestrator?.cotInjection).toBe("always");
      expect(reloaded.script?.cotInjection).toBe("prefill");
      expect(reloaded.pcb_layout?.cotInjection).toBe("off");
    } finally {
      writeAgentRoleModels(db, prev);
    }
  });

  test("persists global 32k CoT circuit breaker and atomically syncs agent-cot-config.json", async () => {
    const db = await getDb();
    const prevModels = readAgentRoleModels(db);
    const prevBreaker = readCotCircuitBreakerEnabled(db);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-cot-sync-"));
    const nestedPiHome = path.join(tmpRoot, "nested", "pi-home");

    try {
      // Defaults: execution roles gated, others off
      expect(DEFAULT_COT_INJECTION_BY_ROLE.script).toBe("gated");
      expect(DEFAULT_COT_INJECTION_BY_ROLE.pcb_layout).toBe("gated");
      expect(DEFAULT_COT_INJECTION_BY_ROLE.pcb_review).toBe("gated");
      expect(DEFAULT_COT_INJECTION_BY_ROLE.orchestrator).toBe("off");
      expect(DEFAULT_COT_INJECTION_BY_ROLE.selection).toBe("off");
      expect(DEFAULT_COT_INJECTION_BY_ROLE.audit).toBe("off");

      writeAgentRoleModels(db, {
        orchestrator: { provider: "", modelId: "", cotInjection: "always" },
        script: { provider: "deepseek", modelId: "deepseek-reasoner", cotInjection: "prefill" },
      });
      expect(writeCotCircuitBreakerEnabled(db, false)).toBe(false);
      expect(readCotCircuitBreakerEnabled(db)).toBe(false);

      const synced = syncAgentCotConfigFile(db, nestedPiHome);
      const configPath = path.join(nestedPiHome, AGENT_COT_CONFIG_FILENAME);
      expect(fs.existsSync(configPath)).toBe(true);
      expect(synced.version).toBe(1);
      expect(synced.circuitBreakerEnabled).toBe(false);
      expect(synced.circuitBreakerMaxTokens).toBe(32768);
      expect(synced.stallTimeoutMs).toBe(90000);
      expect(synced.hardTimeoutMs).toBe(360000);
      expect(synced.roles.orchestrator).toBe("always");
      expect(synced.roles.script).toBe("prefill");
      expect(synced.roles.pcb_layout).toBe("gated");
      expect(synced.roles.pcb_review).toBe("gated");
      expect(synced.roles.audit).toBe("off");

      const onDisk = JSON.parse(fs.readFileSync(configPath, "utf8")) as typeof synced;
      expect(onDisk.roles.script).toBe("prefill");
      expect(onDisk.circuitBreakerEnabled).toBe(false);

      // Re-enable and verify existing custom thresholds are preserved on re-sync
      fs.writeFileSync(
        configPath,
        JSON.stringify({ ...onDisk, circuitBreakerMaxTokens: 40960 }, null, 2),
        "utf8",
      );
      writeCotCircuitBreakerEnabled(db, true);
      const resynced = syncAgentCotConfigFile(db, nestedPiHome);
      expect(resynced.circuitBreakerEnabled).toBe(true);
      expect(resynced.circuitBreakerMaxTokens).toBe(40960);
    } finally {
      writeAgentRoleModels(db, prevModels);
      writeCotCircuitBreakerEnabled(db, prevBreaker);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("reads and selectively or fully clears cot-prefill-cache.json", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-prefill-cache-"));
    try {
      expect(readCotPrefillCache(tmpDir)).toEqual({ version: 1, entries: {} });

      const now = Date.now();
      const cachePath = path.join(tmpDir, COT_PREFILL_CACHE_FILENAME);
      fs.writeFileSync(
        cachePath,
        JSON.stringify(
          {
            version: 1,
            entries: {
              k1: {
                key: "deepseek|openai-completions|https://api.deepseek.com|deepseek-reasoner|1",
                provider: "deepseek",
                api: "openai-completions",
                modelId: "deepseek-reasoner",
                thinkingEnabled: true,
                status: "unsupported",
                reason: "400 prefill disabled",
                probedAt: now - 1000,
                expiresAt: now + 86400_000,
              },
              k2: {
                key: "opencode-go|openai-completions|https://api.example.com|qwen3.8-max|1",
                provider: "opencode-go",
                api: "openai-completions",
                modelId: "qwen3.8-max",
                thinkingEnabled: true,
                status: "supported_reasoning",
                probedAt: now,
                expiresAt: now + 86400_000,
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const loaded = readCotPrefillCache(tmpDir);
      expect(Object.keys(loaded.entries)).toEqual(["k1", "k2"]);
      expect(loaded.entries.k1?.status).toBe("unsupported");

      const afterTargeted = clearCotPrefillCache(tmpDir, {
        provider: "deepseek",
        modelId: "deepseek-reasoner",
      });
      expect(Object.keys(afterTargeted.entries)).toEqual(["k2"]);

      const afterAll = clearCotPrefillCache(tmpDir);
      expect(afterAll.entries).toEqual({});
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("agent-models route PUT and POST hot-sync agent-cot-config.json and clear prefill cache", async () => {
    const db = await getDb();
    const prevModels = readAgentRoleModels(db);
    const prevPresets = readAgentRoleModelPresetsStore(db);
    const prevBreaker = readCotCircuitBreakerEnabled(db);
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-route-cot-"));

    try {
      process.env.PI_CODING_AGENT_DIR = tmpDir;

      // 1. PUT saves roleModels + cotCircuitBreakerEnabled and hot-syncs config file
      const putRes = await agentModelsPut(
        new Request("http://localhost/api/settings/agent-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            roleModels: {
              script: { provider: "deepseek", modelId: "deepseek-reasoner", cotInjection: "always" },
              pcb_layout: { provider: "", modelId: "", cotInjection: "off" },
            },
            cotCircuitBreakerEnabled: false,
          }),
        }),
      );
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as {
        data: { cotCircuitBreakerEnabled: boolean; roleModels: Record<string, { cotInjection?: string }> };
      };
      expect(putJson.data.cotCircuitBreakerEnabled).toBe(false);
      expect(putJson.data.roleModels.script?.cotInjection).toBe("always");
      expect(putJson.data.roleModels.pcb_layout?.cotInjection).toBe("off");

      const cfg1 = JSON.parse(
        fs.readFileSync(path.join(tmpDir, AGENT_COT_CONFIG_FILENAME), "utf8"),
      ) as { circuitBreakerEnabled: boolean; roles: Record<string, string> };
      expect(cfg1.circuitBreakerEnabled).toBe(false);
      expect(cfg1.roles.script).toBe("always");
      expect(cfg1.roles.pcb_layout).toBe("off");

      // 2. POST save_preset & apply_preset hot-sync cotInjection immediately
      const saveRes = await agentModelsPost(
        new Request("http://localhost/api/settings/agent-models", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "save_preset",
            name: "Prefill Preset",
            cotCircuitBreakerEnabled: true,
            roleModels: {
              script: { provider: "opencode-go", modelId: "qwen3.8-max", cotInjection: "prefill" },
            },
          }),
        }),
      );
      const saveJson = (await saveRes.json()) as { data: { preset: { id: string } } };
      const presetId = saveJson.data.preset.id;

      // Overwrite active roleModels to off
      await agentModelsPut(
        new Request("http://localhost/api/settings/agent-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            roleModels: {
              script: { provider: "", modelId: "", cotInjection: "off" },
            },
          }),
        }),
      );

      // Apply saved preset -> script must hot-sync back to "prefill"
      const applyRes = await agentModelsPost(
        new Request("http://localhost/api/settings/agent-models", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "apply_preset", id: presetId }),
        }),
      );
      expect(applyRes.status).toBe(200);
      const cfg2 = JSON.parse(
        fs.readFileSync(path.join(tmpDir, AGENT_COT_CONFIG_FILENAME), "utf8"),
      ) as { circuitBreakerEnabled: boolean; roles: Record<string, string> };
      expect(cfg2.circuitBreakerEnabled).toBe(true);
      expect(cfg2.roles.script).toBe("prefill");

      // 3. POST clear_prefill_cache removes targeted entry and returns refreshed array
      fs.writeFileSync(
        path.join(tmpDir, COT_PREFILL_CACHE_FILENAME),
        JSON.stringify({
          version: 1,
          entries: {
            a: {
              key: "p1|api|url|m1|1",
              provider: "p1",
              api: "api",
              modelId: "m1",
              thinkingEnabled: true,
              status: "supported_text",
              probedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            },
            b: {
              key: "p2|api|url|m2|1",
              provider: "p2",
              api: "api",
              modelId: "m2",
              thinkingEnabled: true,
              status: "unsupported",
              probedAt: Date.now(),
              expiresAt: Date.now() + 60_000,
            },
          },
        }),
        "utf8",
      );

      const clearRes = await agentModelsPost(
        new Request("http://localhost/api/settings/agent-models", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "clear_prefill_cache", provider: "p1", modelId: "m1" }),
        }),
      );
      expect(clearRes.status).toBe(200);
      const clearJson = (await clearRes.json()) as {
        data: { prefillCache: Array<{ provider: string; modelId: string }> };
      };
      expect(clearJson.data.prefillCache.length).toBe(1);
      expect(clearJson.data.prefillCache[0]?.modelId).toBe("m2");
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      writeAgentRoleModels(db, prevModels);
      writeAgentRoleModelPresetsStore(db, prevPresets);
      writeCotCircuitBreakerEnabled(db, prevBreaker);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
