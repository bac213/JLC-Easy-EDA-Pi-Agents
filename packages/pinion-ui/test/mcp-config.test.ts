import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { ensurePdfReaderMcpServer } from "@/lib/pi/mcp-config";

const originalBin = process.env.EDA_PDF_READER_MCP_BIN;
const originalRuntime = process.env.PI_RUNTIME_BINARY;
const originalNode = process.env.PI_NODE_BINARY;

function makePiHome(mcp: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-mcp-"));
  fs.writeFileSync(
    path.join(dir, "mcp.json"),
    typeof mcp === "string" ? mcp : `${JSON.stringify(mcp, null, 2)}\n`,
    "utf8",
  );
  return dir;
}

function makeLauncher(name = "pdf-reader-mcp.js"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-mcp-bin-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, "// fake launcher\n", "utf8");
  return file;
}

function readCfg(piHome: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(piHome, "mcp.json"), "utf8"));
}

afterEach(() => {
  if (originalBin === undefined) delete process.env.EDA_PDF_READER_MCP_BIN;
  else process.env.EDA_PDF_READER_MCP_BIN = originalBin;
  if (originalRuntime === undefined) delete process.env.PI_RUNTIME_BINARY;
  else process.env.PI_RUNTIME_BINARY = originalRuntime;
  if (originalNode === undefined) delete process.env.PI_NODE_BINARY;
  else process.env.PI_NODE_BINARY = originalNode;
});

describe("ensurePdfReaderMcpServer", () => {
  test("rewrites legacy node + relative launcher to Bun runtime + absolute path and preserves everything else", () => {
    const launcher = makeLauncher();
    process.env.EDA_PDF_READER_MCP_BIN = launcher;
    const piHome = makePiHome({
      mcpServers: {
        pdf_reader: {
          command: "node",
          args: ["../../node_modules/@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js"],
          exposure: "direct",
          description: "PDF 阅读",
        },
        other: { command: "npx", args: ["-y", "some-server"] },
      },
    });

    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(true);
    expect(res.outcome).toBe("repaired");
    expect(res.launcherPath).toBe(launcher);

    const cfg = readCfg(piHome);
    expect(cfg.mcpServers.pdf_reader.command).toBe(process.execPath);
    expect(cfg.mcpServers.pdf_reader.args[0]).toBe(launcher);
    expect(path.isAbsolute(cfg.mcpServers.pdf_reader.args[0])).toBe(true);
    expect(cfg.mcpServers.pdf_reader.exposure).toBe("direct");
    expect(cfg.mcpServers.pdf_reader.description).toBe("PDF 阅读");
    expect(cfg.mcpServers.other).toEqual({ command: "npx", args: ["-y", "some-server"] });
  });

  test("migrates legacy node command even when the JS launcher path is already absolute", () => {
    const launcher = makeLauncher();
    process.env.EDA_PDF_READER_MCP_BIN = launcher;
    const piHome = makePiHome({
      mcpServers: { pdf_reader: { command: "node", args: [launcher], exposure: "direct" } },
    });

    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(true);
    expect(res.outcome).toBe("repaired");
    const cfg = readCfg(piHome);
    expect(cfg.mcpServers.pdf_reader.command).toBe(process.execPath);
    expect(cfg.mcpServers.pdf_reader.args).toEqual([launcher]);
  });

  test("prefers direct native anymd binary with empty args when configured/present", () => {
    const nativeName = process.platform === "win32" ? "anymd.exe" : "anymd";
    const nativeBin = makeLauncher(nativeName);
    process.env.EDA_PDF_READER_MCP_BIN = nativeBin;
    const piHome = makePiHome({
      mcpServers: {
        pdf_reader: {
          command: "node",
          args: ["../../node_modules/@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js"],
          exposure: "direct",
        },
      },
    });

    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(true);
    expect(res.outcome).toBe("repaired");
    expect(res.launcherPath).toBe(nativeBin);
    const cfg = readCfg(piHome);
    expect(cfg.mcpServers.pdf_reader.command).toBe(nativeBin);
    expect(cfg.mcpServers.pdf_reader.args).toEqual([]);
  });

  test("leaves an already usable Bun or direct native launcher untouched (no rewrite)", () => {
    const launcher = makeLauncher();
    const piHomeBun = makePiHome({
      mcpServers: { pdf_reader: { command: process.execPath, args: [launcher], exposure: "direct" } },
    });
    const beforeBun = fs.readFileSync(path.join(piHomeBun, "mcp.json"), "utf8");
    const resBun = ensurePdfReaderMcpServer(piHomeBun);
    expect(resBun.changed).toBe(false);
    expect(resBun.outcome).toBe("already-usable");
    expect(fs.readFileSync(path.join(piHomeBun, "mcp.json"), "utf8")).toBe(beforeBun);

    const nativeName = process.platform === "win32" ? "anymd.exe" : "anymd";
    const nativeBin = makeLauncher(nativeName);
    const piHomeNative = makePiHome({
      mcpServers: { pdf_reader: { command: nativeBin, args: [], exposure: "direct" } },
    });
    const beforeNative = fs.readFileSync(path.join(piHomeNative, "mcp.json"), "utf8");
    const resNative = ensurePdfReaderMcpServer(piHomeNative);
    expect(resNative.changed).toBe(false);
    expect(resNative.outcome).toBe("already-usable");
    expect(fs.readFileSync(path.join(piHomeNative, "mcp.json"), "utf8")).toBe(beforeNative);
  });

  test("repairs a stale absolute path that no longer exists", () => {
    const launcher = makeLauncher();
    process.env.EDA_PDF_READER_MCP_BIN = launcher;
    const piHome = makePiHome({
      mcpServers: {
        pdf_reader: {
          command: "node",
          args: [path.join(os.tmpdir(), "gone", "pdf-reader-mcp.js")],
        },
      },
    });

    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.outcome).toBe("repaired");
    const cfg = readCfg(piHome);
    expect(cfg.mcpServers.pdf_reader.command).toBe(process.execPath);
    expect(cfg.mcpServers.pdf_reader.args[0]).toBe(launcher);
    // Missing exposure/description get safe defaults instead of being dropped.
    expect(cfg.mcpServers.pdf_reader.exposure).toBe("direct");
    expect(typeof cfg.mcpServers.pdf_reader.description).toBe("string");
  });

  test("never rewrites an unparseable mcp.json", () => {
    const piHome = makePiHome("{ not json");
    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(false);
    expect(res.outcome).toBe("unreadable");
    expect(fs.readFileSync(path.join(piHome, "mcp.json"), "utf8")).toBe("{ not json");
  });

  test("never touches a user-configured server that is not the bundled launcher", () => {
    const piHome = makePiHome({
      mcpServers: { pdf_reader: { command: "npx", args: ["-y", "@sylphx/anymd"] } },
    });
    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(false);
    expect(res.outcome).toBe("custom");
    expect(readCfg(piHome).mcpServers.pdf_reader.args).toEqual(["-y", "@sylphx/anymd"]);
  });

  test("no pdf_reader entry is a no-op", () => {
    const piHome = makePiHome({ mcpServers: { other: { command: "npx", args: [] } } });
    const res = ensurePdfReaderMcpServer(piHome);
    expect(res.changed).toBe(false);
    expect(res.outcome).toBe("no-entry");
  });

  test("missing mcp.json is a no-op (never creates one)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-mcp-empty-"));
    const res = ensurePdfReaderMcpServer(dir);
    expect(res.changed).toBe(false);
    expect(res.outcome).toBe("no-entry");
    expect(fs.existsSync(path.join(dir, "mcp.json"))).toBe(false);
  });
});
