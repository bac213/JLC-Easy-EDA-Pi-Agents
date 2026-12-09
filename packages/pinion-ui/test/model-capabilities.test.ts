import { describe, expect, test } from "bun:test";
import {
  enrichModelWithCapabilities,
  parseModelsDevThinkingLevels,
} from "@/lib/control/modelCapabilities";

describe("parseModelsDevThinkingLevels", () => {
  test("returns ['off'] when reasoning is false and no options exist", () => {
    expect(parseModelsDevThinkingLevels(false, undefined)).toEqual(["off"]);
    expect(parseModelsDevThinkingLevels(false, [])).toEqual(["off"]);
  });

  test("maps effort values including 'none' -> 'off' in canonical order", () => {
    expect(
      parseModelsDevThinkingLevels(true, [
        { type: "effort", values: ["high", "none", "low", "max"] },
      ]),
    ).toEqual(["off", "low", "high", "max"]);

    expect(
      parseModelsDevThinkingLevels(true, [
        { type: "effort", values: ["low", "medium", "high"] },
      ]),
    ).toEqual(["low", "medium", "high"]);
  });

  test("combines toggle + effort cleanly", () => {
    expect(
      parseModelsDevThinkingLevels(true, [
        { type: "toggle" },
        { type: "effort", values: ["low", "high", "max"] },
      ]),
    ).toEqual(["off", "low", "high", "max"]);
  });

  test("maps toggle-only reasoning models to ['off', 'high']", () => {
    expect(parseModelsDevThinkingLevels(true, [{ type: "toggle" }])).toEqual(["off", "high"]);
  });

  test("maps toggle + budget_tokens models to off/low/medium/high", () => {
    expect(
      parseModelsDevThinkingLevels(true, [
        { type: "toggle" },
        { type: "budget_tokens", min: 1024 },
      ]),
    ).toEqual(["off", "low", "medium", "high"]);
  });
});

describe("enrichModelWithCapabilities", () => {
  test("enriches known models from models-dev-cache with vision, pdf, and thinkingLevels", () => {
    const mistral = enrichModelWithCapabilities({
      provider: "mistral",
      id: "mistral-large-4",
      name: "Mistral Large 4",
    });
    expect(mistral.supportsVision).toBe(true);
    expect(mistral.supportsPdf).toBe(true);
    expect(mistral.thinkingLevels).toEqual(["low", "medium", "high"]);

    const glm = enrichModelWithCapabilities({
      provider: "zai",
      id: "glm-5.1",
      name: "GLM-5.1",
    });
    expect(glm.supportsVision).toBe(false);
    expect(glm.supportsPdf).toBe(false);
    expect(glm.thinkingLevels).toEqual(["off", "high"]);
  });
});
