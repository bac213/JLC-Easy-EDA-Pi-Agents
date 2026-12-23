import fs from "node:fs";
import path from "node:path";

/**
 * Keep the bundled `pdf_reader` MCP server startable from ANY session directory
 * without depending on a system Node.js installation.
 *
 * `mcp.json` ships a portable relative launcher path, which only resolves when the
 * session cwd sits directly under `release/agent/workspaces/<uuid>`. Sessions run in
 * the user's real project directory (e.g. `Documents/LCEDA-Pro/projects/<name>`), so
 * relative paths fail and pi reports `pdf_reader: failed: MCP connection closed`.
 *
 * Pi has no CLI flag for MCP servers and does not expand `${VAR}` in `args` (only in
 * `env` / `headers`), so the entry is rewritten to an absolute path:
 * 1. Prefer the bundled native Rust `anymd` executable (`@sylphx/anymd-<platform>/anymd(.exe)`)
 *    directly — zero JS runtime dependency and avoids Windows `spawnSync` wrapper overhead.
 * 2. Otherwise run the bundled JS launcher (`pdf-reader-mcp.js` / `anymd.js`) via the
 *    bundled Bun runtime (`PI_RUNTIME_BINARY` / `PI_NODE_BINARY` / `process.execPath`).
 *
 * Legacy entries with `command: "node"` are automatically migrated off Node. Only the
 * managed bundled launcher is touched; user-defined servers, exposure, env and every
 * other field are preserved.
 */

const LAUNCHER_SEGMENTS = ["node_modules", "@sylphx", "pdf-reader-mcp", "bin", "pdf-reader-mcp.js"];
const DEFAULT_DESCRIPTION = "PDF 阅读：按页读取文本、渲染页面原图（数据手册精读用）";

const ANYMD_PLATFORMS: Record<string, string> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-x64": "linux-x64-gnu",
  "linux-arm64": "linux-arm64-gnu",
  "win32-x64": "win32-x64-msvc",
};

export type McpConfigOutcome =
  | "repaired"
  | "already-usable"
  | "no-entry"
  | "unreadable"
  | "custom"
  | "launcher-not-found";

export interface McpConfigResult {
  changed: boolean;
  outcome: McpConfigOutcome;
  /** Absolute launcher or native binary path in use after this call (when known). */
  launcherPath?: string;
}

function resolvePiHomeDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function resolveJsRuntimeBinary(): string {
  const explicit = process.env.PI_RUNTIME_BINARY?.trim() || process.env.PI_NODE_BINARY?.trim();
  if (explicit) return explicit;
  if (typeof Bun !== "undefined" && process.execPath) return process.execPath;
  return process.platform === "win32" ? "bun.exe" : "bun";
}

function isNodeCommand(cmd: string): boolean {
  const base = path.basename(cmd.trim()).toLowerCase();
  return base === "node" || base === "node.exe";
}

function isJsScriptPath(p: string): boolean {
  return /\.(m?js|cjs)$/i.test(p.trim());
}

function isNativeAnymdPath(p: string): boolean {
  return /(^|[\\/])anymd(\.exe)?$/i.test(p.trim());
}

function isManagedJsLauncher(p: string): boolean {
  return /(^|[\\/])(pdf-reader-mcp\.js|anymd\.js)$/i.test(p.trim());
}

/** Walk up from a file until the enclosing `node_modules` directory is found. */
function findNodeModulesRoot(file: string): string | null {
  let dir = path.dirname(path.resolve(file));
  for (let i = 0; i < 12; i++) {
    if (path.basename(dir) === "node_modules") return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function candidateSearchBases(piHome: string): string[] {
  const bases: string[] = [];
  const piBin = process.env.PI_BINARY?.trim();
  if (piBin) {
    const nm = findNodeModulesRoot(piBin);
    if (nm) bases.push(path.dirname(nm));
  }
  bases.push(
    piHome,
    path.resolve(piHome, ".."),
    path.resolve(piHome, "..", ".."),
    process.cwd(),
    path.resolve(process.cwd(), ".."),
    path.resolve(process.cwd(), "..", ".."),
  );
  return bases;
}

function candidateNativeBinaries(piHome: string): string[] {
  const platKey = ANYMD_PLATFORMS[`${process.platform}-${process.arch}`];
  if (!platKey) return [];
  const exe = process.platform === "win32" ? "anymd.exe" : "anymd";
  const pkgName = `anymd-${platKey}`;
  const out: string[] = [];
  for (const base of candidateSearchBases(piHome)) {
    out.push(path.join(base, "node_modules", "@sylphx", pkgName, exe));
  }
  return out;
}

function candidateJsLaunchers(piHome: string): string[] {
  const out: string[] = [];
  for (const base of candidateSearchBases(piHome)) {
    out.push(path.join(base, ...LAUNCHER_SEGMENTS));
  }
  return out;
}

function fileExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function resolveTarget(piHome: string): { kind: "native" | "js"; targetPath: string } | null {
  const explicit = process.env.EDA_PDF_READER_MCP_BIN?.trim();
  if (explicit) {
    if (!fileExists(explicit)) return null;
    return isJsScriptPath(explicit)
      ? { kind: "js", targetPath: explicit }
      : { kind: "native", targetPath: explicit };
  }

  const nativeBin = candidateNativeBinaries(piHome).find(fileExists);
  if (nativeBin) return { kind: "native", targetPath: nativeBin };

  const jsLauncher = candidateJsLaunchers(piHome).find(fileExists);
  if (jsLauncher) return { kind: "js", targetPath: jsLauncher };

  return null;
}

/**
 * Point `mcpServers.pdf_reader` at an absolute native `anymd` binary (or Bun-launched JS
 * fallback) when the configured entry cannot be resolved or still depends on `node`.
 * Never creates or rewrites an unparseable file, and never touches entries the user
 * configured to run something other than the bundled launcher.
 */
export function ensurePdfReaderMcpServer(piHome: string = resolvePiHomeDir()): McpConfigResult {
  const cfgPath = path.join(piHome, "mcp.json");
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, "utf8");
  } catch {
    return { changed: false, outcome: "no-entry" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { changed: false, outcome: "unreadable" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { changed: false, outcome: "unreadable" };
  }

  const cfg = parsed as { mcpServers?: Record<string, unknown> };
  const servers = cfg.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return { changed: false, outcome: "no-entry" };
  }
  const entry = servers.pdf_reader;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { changed: false, outcome: "no-entry" };
  }

  const record = entry as Record<string, unknown>;
  const currentCmd = typeof record.command === "string" ? record.command.trim() : "";
  const args = Array.isArray(record.args) ? record.args : [];
  const first = typeof args[0] === "string" ? args[0].trim() : "";

  const isDirectNative = isNativeAnymdPath(currentCmd);
  const isBundledJs = isManagedJsLauncher(first);

  // Only the bundled launcher (JS shim or native anymd binary) is managed; anything else is a user choice.
  if (!isDirectNative && !isBundledJs && (currentCmd || first)) {
    return { changed: false, outcome: "custom" };
  }

  const cwd = typeof record.cwd === "string" && path.isAbsolute(record.cwd) ? record.cwd : "";

  if (isDirectNative) {
    const resolvedCmd = path.isAbsolute(currentCmd) ? currentCmd : cwd ? path.resolve(cwd, currentCmd) : "";
    if (resolvedCmd && fileExists(resolvedCmd)) {
      return { changed: false, outcome: "already-usable", launcherPath: resolvedCmd };
    }
  } else if (isBundledJs && currentCmd && !isNodeCommand(currentCmd)) {
    const cmdOk = path.isAbsolute(currentCmd)
      ? fileExists(currentCmd)
      : /^bun(\.exe)?$/i.test(currentCmd);
    const resolvedFirst = path.isAbsolute(first) ? first : cwd ? path.resolve(cwd, first) : "";
    if (cmdOk && resolvedFirst && fileExists(resolvedFirst)) {
      return { changed: false, outcome: "already-usable", launcherPath: resolvedFirst };
    }
  }

  const target = resolveTarget(piHome);
  if (!target) return { changed: false, outcome: "launcher-not-found" };

  const extraArgs = isBundledJs ? args.slice(1) : args;
  const nextCommand = target.kind === "native" ? target.targetPath : resolveJsRuntimeBinary();
  const nextArgs = target.kind === "native" ? extraArgs : [target.targetPath, ...extraArgs];

  servers.pdf_reader = {
    ...record,
    command: nextCommand,
    args: nextArgs,
    ...(record.exposure ? {} : { exposure: "direct" }),
    ...(record.description ? {} : { description: DEFAULT_DESCRIPTION }),
  };

  try {
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch {
    return { changed: false, outcome: "unreadable" };
  }
  return { changed: true, outcome: "repaired", launcherPath: target.targetPath };
}
