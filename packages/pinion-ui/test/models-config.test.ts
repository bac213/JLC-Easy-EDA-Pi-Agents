import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCustomPiModelEntry,
  buildPiModelEntryFromCatalog,
  isCatalogChatModel,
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

  test("filters non-text image/video models, clamps zero contextWindow/maxTokens > 0, and repairs broken alibaba-token-plan-cn models.json", () => {
    const alibabaCatalog: Record<string, ModelsDevProviderLike> = {
      "alibaba-token-plan-cn": {
        id: "alibaba-token-plan-cn",
        npm: "@ai-sdk/openai-compatible",
        api: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        models: {
          "qwen3.5-plus": {
            id: "qwen3.5-plus",
            name: "Qwen3.5 Plus",
            reasoning: true,
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 131072, output: 16384 },
          },
          "qwen-zero-limit-chat": {
            id: "qwen-zero-limit-chat",
            name: "Qwen Zero Limit Chat",
            reasoning: false,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 0, output: 0 },
          },
          "qwen-image-2.0": {
            id: "qwen-image-2.0",
            name: "Qwen Image 2.0",
            reasoning: false,
            modalities: { input: ["text", "image"], output: ["image"] },
            limit: { context: 8192, output: 0 },
          },
          "happyhorse-1.1-t2v": {
            id: "happyhorse-1.1-t2v",
            name: "HappyHorse 1.1 Text-to-Video",
            reasoning: false,
            modalities: { input: ["text"], output: ["video"] },
            limit: { context: 0, output: 0 },
          },
        },
      },
    };

    expect(isCatalogChatModel(alibabaCatalog["alibaba-token-plan-cn"]!.models!["qwen3.5-plus"])).toBe(true);
    expect(isCatalogChatModel(alibabaCatalog["alibaba-token-plan-cn"]!.models!["qwen-image-2.0"])).toBe(false);
    expect(isCatalogChatModel(alibabaCatalog["alibaba-token-plan-cn"]!.models!["happyhorse-1.1-t2v"])).toBe(false);

    // Even if a chat model in catalog has limit.context=0 / limit.output=0, builder clamps strictly > 0
    const clamped = buildPiModelEntryFromCatalog({
      providerId: "alibaba-token-plan-cn",
      api: "openai-completions",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: alibabaCatalog["alibaba-token-plan-cn"]!.models!["qwen-zero-limit-chat"]!,
    });
    expect(clamped.contextWindow).toBe(128000);
    expect(clamped.maxTokens).toBe(16384);

    // Repair an existing broken models.json containing both non-chat 0-limit entries and a 0-limit chat entry
    const broken: PiModelsJsonDoc = {
      providers: {
        "alibaba-token-plan-cn": {
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          api: "openai-completions",
          apiKey: "sk-ali",
          models: [
            { id: "qwen-image-2.0", name: "Qwen Image 2.0", reasoning: false, contextWindow: 8192, maxTokens: 0 },
            { id: "qwen3.5-plus", name: "Qwen3.5 Plus", reasoning: true, contextWindow: 131072, maxTokens: 16384 },
            { id: "qwen-zero-limit-chat", name: "Qwen Zero Limit Chat", reasoning: false, contextWindow: 0, maxTokens: 0 },
            { id: "happyhorse-1.1-t2v", name: "HappyHorse 1.1 Text-to-Video", reasoning: false, contextWindow: 0, maxTokens: 0 },
          ],
        },
      },
    };

    const repaired = repairModelsJsonDoc(broken, alibabaCatalog);
    expect(repaired.changed).toBe(true);
    expect(repaired.repairedProviders).toEqual(["alibaba-token-plan-cn"]);
    const modelsAfter = repaired.doc.providers!["alibaba-token-plan-cn"]!.models!;
    expect(modelsAfter.map((m) => m.id)).toEqual(["qwen3.5-plus", "qwen-zero-limit-chat"]);
    expect(modelsAfter[1]!.contextWindow).toBe(128000);
    expect(modelsAfter[1]!.maxTokens).toBe(16384);

    // Idempotent on second pass
    const second = repairModelsJsonDoc(repaired.doc, alibabaCatalog);
    expect(second.changed).toBe(false);
  });
});
