import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GET, POST, PUT } from "@/app/api/settings/neural/route";
import { I18nProvider } from "@/components/I18nProvider";
import { NeuralModelsSettingsSection } from "@/components/NeuralModelsSettingsSection";
import { SettingsModal } from "@/components/SettingsModal";
import {
  NEURAL_MODEL_IDS,
  readNeuralToolsConfig,
  sanitizeNeuralConfig,
  writeNeuralToolsConfig,
} from "@/lib/eda/neural-config";

interface RecordedRequest {
  method: string;
  pathname: string;
  caller: string | null;
  controlSecret: string | null;
  body: Record<string, unknown> | null;
}

const savedEnv = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  EDA_DAEMON_URL: process.env.EDA_DAEMON_URL,
  EDA_CONTROL_SECRET: process.env.EDA_CONTROL_SECRET,
};

const tempDirs: string[] = [];
const liveServers: Array<ReturnType<typeof Bun.serve>> = [];
let prevFetchBeforeTest: typeof globalThis.fetch | null = null;

function restoreEnvKey(key: keyof typeof savedEnv): void {
  const prev = savedEnv[key];
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

function makeTempPiHome(secret?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-neural-settings-"));
  tempDirs.push(dir);
  if (secret) {
    fs.writeFileSync(path.join(dir, ".control-secret"), `${secret}\n`, "utf8");
  }
  return dir;
}

function seedToolsConfig(piHome: string, extra?: Record<string, unknown>): string {
  const cfgPath = path.join(piHome, "tools-config.json");
  const initial = {
    search: { provider: "tavily", tavilyApiKey: "tvly-keep" },
    vision: { enabled: true, provider: "mistral", modelId: "mistral-large-4" },
    ocr: {
      enabled: true,
      provider: "mistral",
      modelId: "mistral-ocr-4-1",
      autoFallbackScanned: true,
    },
    memory: {
      enabled: true,
      maxVectorSpaces: 2,
      embedding: { provider: "local-onnx", modelId: "onnx-community/embeddinggemma-2-ONNX" },
    },
    futureUnknownSection: { preserved: 42 },
    ...(extra ?? {}),
  };
  fs.writeFileSync(cfgPath, `${JSON.stringify(initial, null, 2)}\n`, "utf8");
  return cfgPath;
}

function startMockDaemon(handlers?: {
  status?: Record<string, unknown>;
  rustStatus?: Record<string, unknown>;
  reload?: Record<string, unknown>;
  test?: Record<string, unknown>;
}) {
  const requests: RecordedRequest[] = [];
  const defaultStatus = handlers?.status ?? {
    ok: true,
    enabled: true,
    runtimeReady: true,
    ortVersion: "1.20.1",
    pythonBin: "E:/rwkk/tools/pcb-gnn-lab/.venv/Scripts/python.exe",
    providers: ["cuda", "directml", "cpu"],
    availableProviders: ["CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"],
    vramUsedMb: 512,
    models: NEURAL_MODEL_IDS.map((id) => ({
      id,
      version: "v3",
      exists: true,
      bytes: 5_242_880,
      shaVerified: true,
    })),
  };
  const defaultRustStatus = handlers?.rustStatus ?? {
    ok: true,
    available: true,
    workerAlive: true,
    gnnModelAvailable: true,
    gnnTemplatesAvailable: true,
  };
  const defaultReload = handlers?.reload ?? {
    ok: true,
    reloaded: true,
    status: defaultStatus,
  };
  const defaultTest = handlers?.test ?? {
    ok: true,
    runtimeReady: true,
    ortVersion: "1.20.1",
    availableProviders: ["CUDAExecutionProvider", "CPUExecutionProvider"],
    vramUsedMb: 420,
    smokeInfer: {
      ok: true,
      modelId: "draft",
      providerUsed: "cuda",
      latencyMs: 11.4,
    },
    hint: null,
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      let body: Record<string, unknown> | null = null;
      if (req.method === "POST") {
        body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      }
      requests.push({
        method: req.method,
        pathname: url.pathname,
        caller: req.headers.get("x-eda-caller"),
        controlSecret: req.headers.get("x-eda-control-secret"),
        body,
      });

      if (url.pathname === "/api/eda/neural/status" && req.method === "GET") {
        return Response.json(defaultStatus);
      }
      if (url.pathname === "/api/eda/pcb/rust-core/status" && req.method === "GET") {
        return Response.json(defaultRustStatus);
      }
      if (url.pathname === "/api/eda/neural/reload" && req.method === "POST") {
        return Response.json(defaultReload);
      }
      if (url.pathname === "/api/eda/neural/test" && req.method === "POST") {
        return Response.json({
          ...defaultTest,
          ...(body?.modelId ? { requestedModelId: body.modelId } : {}),
        });
      }
      return Response.json({ ok: false, error: "not found" }, { status: 404 });
    },
  });
  liveServers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    requests,
    server,
  };
}

beforeEach(() => {
  prevFetchBeforeTest = globalThis.fetch;
  if (typeof Bun !== "undefined" && typeof Bun.fetch === "function") {
    globalThis.fetch = Bun.fetch;
  }
});

afterEach(() => {
  for (const s of liveServers.splice(0)) {
    try {
      s.stop(true);
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  restoreEnvKey("PI_CODING_AGENT_DIR");
  restoreEnvKey("EDA_DAEMON_URL");
  restoreEnvKey("EDA_CONTROL_SECRET");
  if (prevFetchBeforeTest) {
    globalThis.fetch = prevFetchBeforeTest;
    prevFetchBeforeTest = null;
  }
});

describe("neural config sanitization & tools-config.json helpers", () => {
  test("normalizes dml -> directml, clamps VRAM/idle bounds, trims pythonBin, and filters unknown models", () => {
    const out = sanitizeNeuralConfig({
      enabled: false,
      device: "  DML  ",
      vramWarnGb: 99,
      vramHardLimitGb: 5,
      idleUnloadSec: 9999,
      pythonBin: "   C:/venv/Scripts/python.exe   ",
      models: {
        draft: false,
        macro: true,
        micro_turbo: false,
        bogus_model_id: true,
        another_extra: false,
      },
    });

    expect(out.enabled).toBe(false);
    expect(out.device).toBe("directml");
    expect(out.vramWarnGb).toBe(64);
    expect(out.vramHardLimitGb).toBe(64); // clamped to >= vramWarnGb (64) and <= 64
    expect(out.idleUnloadSec).toBe(600);
    expect(out.pythonBin).toBe("C:/venv/Scripts/python.exe");
    expect(Object.keys(out.models).sort()).toEqual([...NEURAL_MODEL_IDS].sort());
    expect(out.models.draft).toBe(false);
    expect(out.models.micro_turbo).toBe(false);
    expect(out.models.draft_judge).toBe(true);
    expect("bogus_model_id" in out.models).toBe(false);

    const low = sanitizeNeuralConfig({
      device: "invalid-device",
      vramWarnGb: 0.5,
      vramHardLimitGb: 1,
      idleUnloadSec: 2,
      pythonBin: "   ",
    });
    expect(low.device).toBe("auto");
    expect(low.vramWarnGb).toBe(2);
    expect(low.vramHardLimitGb).toBe(2);
    expect(low.idleUnloadSec).toBe(10);
    expect(low.pythonBin).toBeUndefined();
  });

  test("writeNeuralToolsConfig preserves vision, ocr, memory, and unknown keys", () => {
    const piHome = makeTempPiHome();
    const cfgPath = seedToolsConfig(piHome);

    const written = writeNeuralToolsConfig(
      {
        enabled: true,
        device: "dml",
        vramWarnGb: 10,
        vramHardLimitGb: 14,
        idleUnloadSec: 90,
        pythonBin: " /opt/ort/bin/python ",
        models: { draft: false, bogus: true },
      },
      piHome,
    );
    expect(written.configPath).toBe(cfgPath);
    expect(written.config.device).toBe("directml");
    expect(written.config.pythonBin).toBe("/opt/ort/bin/python");

    const disk = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(disk.vision.modelId).toBe("mistral-large-4");
    expect(disk.ocr.modelId).toBe("mistral-ocr-4-1");
    expect(disk.memory.embedding.provider).toBe("local-onnx");
    expect(disk.search.tavilyApiKey).toBe("tvly-keep");
    expect(disk.futureUnknownSection).toEqual({ preserved: 42 });
    expect(disk.neural.device).toBe("directml");
    expect(disk.neural.models.draft).toBe(false);
    expect("bogus" in disk.neural.models).toBe(false);

    const reread = readNeuralToolsConfig(piHome);
    expect(reread.config).toEqual(written.config);
  });
});

describe("/api/settings/neural route (GET / PUT / POST)", () => {
  test("GET / PUT / POST forward x-eda-caller + x-eda-control-secret and preserve sibling config keys", async () => {
    const controlSecret = "test-control-secret-xyz";
    const piHome = makeTempPiHome(controlSecret);
    const cfgPath = seedToolsConfig(piHome);
    const daemon = startMockDaemon();

    process.env.PI_CODING_AGENT_DIR = piHome;
    process.env.EDA_DAEMON_URL = daemon.baseUrl;
    delete process.env.EDA_CONTROL_SECRET;

    // 1. GET
    const getRes = await GET();
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; data: Record<string, any> };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.config.enabled).toBe(true);
    expect(getJson.data.config.device).toBe("auto");
    expect(getJson.data.config.vramWarnGb).toBe(12);
    expect(getJson.data.config.vramHardLimitGb).toBe(13.5);
    expect(getJson.data.config.idleUnloadSec).toBe(60);
    expect(getJson.data.configPath).toBe(cfgPath);
    expect(getJson.data.runtimeStatus?.ortVersion).toBe("1.20.1");
    expect(getJson.data.rustCoreStatus?.gnnModelAvailable).toBe(true);

    const statusReq = daemon.requests.find((r) => r.pathname === "/api/eda/neural/status");
    const rustReq = daemon.requests.find((r) => r.pathname === "/api/eda/pcb/rust-core/status");
    expect(statusReq?.caller).toBe("human_ui");
    expect(statusReq?.controlSecret).toBe(controlSecret);
    expect(rustReq?.caller).toBe("human_ui");
    expect(rustReq?.controlSecret).toBe(controlSecret);

    // 2. PUT (dml -> directml, VRAM bounds clamped, sibling keys preserved, triggers reload)
    const putRes = await PUT(
      new Request("http://localhost/api/settings/neural", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          device: "dml",
          vramWarnGb: 16,
          vramHardLimitGb: 12, // below warn -> clamped up to 16
          idleUnloadSec: 1200, // above 600 -> clamped to 600
          pythonBin: "  C:/python-ort/python.exe  ",
          models: {
            draft: true,
            micro_judge_copper: false,
            injected_unknown: true,
          },
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { ok: boolean; data: Record<string, any> };
    expect(putJson.ok).toBe(true);
    expect(putJson.data.reloaded).toBe(true);
    expect(putJson.data.config.device).toBe("directml");
    expect(putJson.data.config.vramWarnGb).toBe(16);
    expect(putJson.data.config.vramHardLimitGb).toBe(16);
    expect(putJson.data.config.idleUnloadSec).toBe(600);
    expect(putJson.data.config.pythonBin).toBe("C:/python-ort/python.exe");
    expect(putJson.data.config.models.micro_judge_copper).toBe(false);
    expect("injected_unknown" in putJson.data.config.models).toBe(false);
    expect(putJson.data.runtimeStatus?.ortVersion).toBe("1.20.1");

    const diskAfterPut = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(diskAfterPut.vision.modelId).toBe("mistral-large-4");
    expect(diskAfterPut.ocr.modelId).toBe("mistral-ocr-4-1");
    expect(diskAfterPut.memory.enabled).toBe(true);
    expect(diskAfterPut.neural.device).toBe("directml");

    const reloadReq = daemon.requests.find((r) => r.pathname === "/api/eda/neural/reload");
    expect(reloadReq?.method).toBe("POST");
    expect(reloadReq?.caller).toBe("human_ui");
    expect(reloadReq?.controlSecret).toBe(controlSecret);

    // 3. POST { action: "test", modelId: "draft" }
    const postRes = await POST(
      new Request("http://localhost/api/settings/neural", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", modelId: "draft" }),
      }),
    );
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as { ok: boolean; data: Record<string, any> };
    expect(postJson.ok).toBe(true);
    expect(postJson.data.runtimeReady).toBe(true);
    expect(postJson.data.ortVersion).toBe("1.20.1");
    expect(postJson.data.availableProviders).toEqual([
      "CUDAExecutionProvider",
      "CPUExecutionProvider",
    ]);
    expect(postJson.data.vramUsedMb).toBe(420);
    expect(postJson.data.smokeInfer.providerUsed).toBe("cuda");
    expect(postJson.data.smokeInfer.latencyMs).toBe(11.4);
    expect(postJson.data.requestedModelId).toBe("draft");

    const testReq = daemon.requests.find((r) => r.pathname === "/api/eda/neural/test");
    expect(testReq?.method).toBe("POST");
    expect(testReq?.caller).toBe("human_ui");
    expect(testReq?.controlSecret).toBe(controlSecret);
    expect(testReq?.body).toEqual({ modelId: "draft" });

    // 4. POST invalid action returns 400
    const badRes = await POST(
      new Request("http://localhost/api/settings/neural", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unknown" }),
      }),
    );
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { ok: boolean; error?: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toBeTruthy();
  });

  test("degrades gracefully on GET / PUT / POST when daemon is offline", async () => {
    const piHome = makeTempPiHome("offline-secret");
    const cfgPath = seedToolsConfig(piHome);

    // Grab an ephemeral unused port by starting and immediately closing a server
    const tempServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("ok"),
    });
    const closedPort = tempServer.port;
    tempServer.stop(true);

    process.env.PI_CODING_AGENT_DIR = piHome;
    process.env.EDA_DAEMON_URL = `http://127.0.0.1:${closedPort}`;

    // GET still returns config & null runtimeStatus
    const getRes = await GET();
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { ok: boolean; data: Record<string, any> };
    expect(getJson.ok).toBe(true);
    expect(getJson.data.config.device).toBe("auto");
    expect(getJson.data.runtimeStatus).toBeNull();
    expect(getJson.data.rustCoreStatus).toBeNull();

    // PUT still writes config atomically with reloaded: false
    const putRes = await PUT(
      new Request("http://localhost/api/settings/neural", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device: "cpu", idleUnloadSec: 45 }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { ok: boolean; data: Record<string, any> };
    expect(putJson.ok).toBe(true);
    expect(putJson.data.reloaded).toBe(false);
    expect(putJson.data.runtimeStatus).toBeNull();
    expect(putJson.data.config.device).toBe("cpu");
    expect(putJson.data.config.idleUnloadSec).toBe(45);

    const disk = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, any>;
    expect(disk.vision.modelId).toBe("mistral-large-4");
    expect(disk.neural.device).toBe("cpu");

    // POST test returns { ok: false, error } cleanly
    const postRes = await POST(
      new Request("http://localhost/api/settings/neural", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test" }),
      }),
    );
    const postJson = (await postRes.json()) as { ok: boolean; error?: string };
    expect(postJson.ok).toBe(false);
    expect(typeof postJson.error).toBe("string");
    expect(postJson.error!.length).toBeGreaterThan(0);
  });
});

describe("NeuralModelsSettingsSection & SettingsModal SSR", () => {
  test("renders all 6 roster names, 7 model IDs, Sense Rust badge, and all 4 device options", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(NeuralModelsSettingsSection, {
          initialRuntimeStatus: {
            enabled: true,
            runtimeReady: true,
            ortVersion: "1.20.1",
            providers: ["CUDAExecutionProvider", "DmlExecutionProvider", "CPUExecutionProvider"],
            models: [
              { id: "draft", version: "v3", exists: true, bytes: 7_398_843, shaVerified: true },
              { id: "draft_judge", version: "v3", exists: true, bytes: 4_300_846, shaVerified: null },
              { id: "macro", version: "v2.1-sch-compact", exists: false, bytes: 6_852_854, shaVerified: false },
            ],
          },
          initialRustCoreStatus: {
            available: true,
            gnnModelAvailable: true,
          },
        }),
      ),
    );

    // Header & master switch
    expect(html).toContain("本地 EDA 神经模型与 GPU 加速");
    expect(html).toContain("启用本地 EDA 神经先验推理");
    expect(html).toContain("2.4ms · 纯 Rust 免 GPU");

    // Live runtime badges
    expect(html).toContain("v1.20.1");
    expect(html).toContain("CUDA");
    expect(html).toContain("DirectML");
    expect(html).toContain("CPU");

    // All 4 device options
    expect(html).toContain("自动优选 (auto)");
    expect(html).toContain("NVIDIA CUDA (cuda)");
    expect(html).toContain("Windows DirectML (directml)");
    expect(html).toContain("纯 CPU (cpu)");

    // Action buttons
    expect(html).toContain("保存并热重载");
    expect(html).toContain("检测 GPU 与推理自检");

    // All 6 roster names
    for (const roster of ["Sense", "Draft", "Draft-Judge", "Macro", "Micro", "Micro-Judge"]) {
      expect(html).toContain(roster);
    }

    // All 7 manifest model IDs
    for (const id of NEURAL_MODEL_IDS) {
      expect(html).toContain(id);
    }

    // Existence, version, MB size, and SHA status badges
    expect(html).toContain("权重存在");
    expect(html).toContain("权重缺失");
    expect(html).toContain("SHA 已校验");
    expect(html).toContain("SHA 不匹配");
    expect(html).toContain("7.06 MB");
  });

  test("SettingsModal exposes the neural tab and renders NeuralModelsSettingsSection", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SettingsModal, {
          initialSection: "neural",
          onClose: () => {},
        }),
      ),
    );

    expect(html).toContain("神经模型");
    expect(html).toContain("本地 EDA 神经模型与 GPU 加速");
    expect(html).toContain("Micro-Judge");
    expect(html).toContain("Sense");
  });
});
