import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCustomPiModelEntry,
  buildPiModelEntryFromCatalog,
  isPiBuiltinProvider,
  repairModelsJsonDoc,
  repairModelsJsonFileSync,
  type ModelsDevProviderLike,
  type PiModelsJsonDoc,
} from "../lib/pi/modelsConfig";

const SAMPLE_CATALOG: Record<string, ModelsDevProviderLike> = {
  "minimax-cn-coding-plan": {
    id: "minimax-cn-coding-plan",
    npm: "@ai-sdk/anthropic",
    api: "https://api.minimax.cn/anthropic/v1",
    models: {
      "MiniMax-M4": {
        id: "MiniMax-M4",
        name: "MiniMax-M4",
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
        ],
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1000000, output: 262144 },
      },
      "MiniMax-M3.1-Flash": {
        id: "MiniMax-M3.1-Flash",
        name: "MiniMax-M3.1-Flash",
        reasoning: true,
        reasoning_options: [
          { type: "effort", values: ["low", "medium", "high", "xhigh", "max"] },
        ],
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1000000, output: 524288 },
      },
      "DeepSeek-Flash": {
        id: "DeepSeek-Flash",
        name: "DeepSeek V4.1 Flash 1214",
        reasoning: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: ["low", "high", "max"] },
        ],
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1000000, output: 393216 },
      },
    },
  },
  "opencode-go": {
    id: "opencode-go",
    npm: "@ai-sdk/openai-compatible",
    api: "https://opencode.ai/inference/go/openai/v1",
    models: {},
  },
};

describe("Pi modelsConfig capability & thinking-effort metadata", () => {
  test("recognizes built-in Pi providers vs custom coding-plan providers", () => {
    expect(isPiBuiltinProvider("opencode-go")).toBe(true);
    expect(isPiBuiltinProvider("minimax-cn")).toBe(true);
    expect(isPiBuiltinProvider("deepseek")).toBe(true);
    expect(isPiBuiltinProvider("minimax-cn-coding-plan")).toBe(false);
  });

  test("catalog builder sets forceAdaptiveThinking and exact thinkingLevelMap for MiniMax/DeepSeek Anthropic models", () => {
    const m4 = buildPiModelEntryFromCatalog({
      providerId: "minimax-cn-coding-plan",
      api: "anthropic-messages",
      baseUrl: "https://api.minimax.cn/anthropic",
      model: SAMPLE_CATALOG["minimax-cn-coding-plan"]!.models!["MiniMax-M4"]!,
    });
    expect(m4.compat?.forceAdaptiveThinking).toBe(true);
    expect(m4.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });

    const ds = buildPiModelEntryFromCatalog({
      providerId: "minimax-cn-coding-plan",
      api: "anthropic-messages",
      baseUrl: "https://api.minimax.cn/anthropic",
      model: SAMPLE_CATALOG["minimax-cn-coding-plan"]!.models!["DeepSeek-Flash"]!,
    });
    expect(ds.compat?.forceAdaptiveThinking).toBe(true);
    expect(ds.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
  });

  test("custom model builder infers reasoning, thinkingFormat, and adaptive flags even without catalog", () => {
    const m4 = buildCustomPiModelEntry({
      providerId: "my-proxy",
      api: "anthropic-messages",
      baseUrl: "https://proxy.example.com/anthropic",
      modelId: "MiniMax-M4",
      catalog: null,
    });
    expect(m4.reasoning).toBe(true);
    expect(m4.compat?.forceAdaptiveThinking).toBe(true);
    expect(m4.thinkingLevelMap?.xhigh).toBe("xhigh");

    const ds = buildCustomPiModelEntry({
      providerId: "my-openai-proxy",
      api: "openai-completions",
      baseUrl: "https://proxy.example.com/v1",
      modelId: "deepseek-v4.1-flash",
      catalog: null,
    });
    expect(ds.reasoning).toBe(true);
    expect(ds.compat?.thinkingFormat).toBe("deepseek");
    expect(ds.compat?.requiresReasoningContentOnAssistantMessages).toBe(true);
  });

  test("repairModelsJsonDoc backfills coding-plan compat and un-clobbers built-in opencode-go idempotently", () => {
    const legacy: PiModelsJsonDoc = {
      providers: {
        "minimax-cn-coding-plan": {
          baseUrl: "https://api.minimax.cn/anthropic",
          api: "anthropic-messages",
          apiKey: "sk-test",
          models: [
            { id: "MiniMax-M4", reasoning: true, maxTokens: 262144 },
            { id: "DeepSeek-Flash", reasoning: true, maxTokens: 393216 },
          ],
        },
        "opencode-go": {
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          api: "openai-completions",
          apiKey: "sk-oc",
          models: [{ id: "deepseek-v4.1-flash", reasoning: true }],
        },
      },
    };

    const first = repairModelsJsonDoc(legacy, SAMPLE_CATALOG);
    expect(first.changed).toBe(true);
    expect(first.repairedProviders).toEqual(["minimax-cn-coding-plan", "opencode-go"]);

    const repairedMinimax = first.doc.providers!["minimax-cn-coding-plan"]!;
    expect(repairedMinimax.models![0]!.compat?.forceAdaptiveThinking).toBe(true);
    expect(repairedMinimax.models![0]!.thinkingLevelMap?.max).toBe("max");
    expect(repairedMinimax.models![1]!.compat?.forceAdaptiveThinking).toBe(true);
    expect(repairedMinimax.models![1]!.thinkingLevelMap?.medium).toBeNull();

    // opencode-go keeps apiKey but drops flat models/api/baseUrl that clobbered built-in multi-protocol definitions
    const repairedOc = first.doc.providers!["opencode-go"]!;
    expect(repairedOc.apiKey).toBe("sk-oc");
    expect(repairedOc.models).toBeUndefined();
    expect(repairedOc.api).toBeUndefined();
    expect(repairedOc.baseUrl).toBeUndefined();

    // Idempotent on second pass
    const second = repairModelsJsonDoc(first.doc, SAMPLE_CATALOG);
    expect(second.changed).toBe(false);
  });

  test("repairModelsJsonFileSync writes repaired models.json on disk and caches mtime", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-models-repair-"));
    try {
      fs.writeFileSync(path.join(dir, "models-dev-cache.json"), JSON.stringify(SAMPLE_CATALOG), "utf8");
      fs.writeFileSync(
        path.join(dir, "models.json"),
        JSON.stringify({
          providers: {
            "minimax-cn-coding-plan": {
              baseUrl: "https://api.minimax.cn/anthropic",
              api: "anthropic-messages",
              models: [{ id: "MiniMax-M4", reasoning: true, maxTokens: 262144 }],
            },
          },
        }),
        "utf8",
      );
      const r1 = repairModelsJsonFileSync(dir);
      expect(r1.changed).toBe(true);
      const written = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8")) as PiModelsJsonDoc;
      expect(written.providers!["minimax-cn-coding-plan"]!.models![0]!.compat?.forceAdaptiveThinking).toBe(true);
      const r2 = repairModelsJsonFileSync(dir);
      expect(r2.changed).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
