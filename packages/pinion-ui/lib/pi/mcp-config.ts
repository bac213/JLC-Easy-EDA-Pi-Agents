import fs from "node:fs";
import path from "node:path";

/**
 * Keep the bundled `pdf_reader` MCP server startable from ANY session directory.
 *
 * `mcp.json` ships a session-relative launcher path (`../../node_modules/@sylphx/pdf-reader-mcp/...`),
 * which only resolves when the session cwd is exactly `release/agent/workspaces/<uuid>`. Sessions
 * run in the user's real project directory (e.g. `Documents/LCEDA-Pro/projects/<name>`), so `node`
 * exits with "Cannot find module" and pi reports `pdf_reader: failed: MCP connection closed`.
 *
 * Pi has no CLI flag for MCP servers and does not expand `${VAR}` in `args` (only in `env` /
 * `headers`), so the entry has to be rewritten to an absolute path. Only the managed launcher path
 * is touched; user-defined servers, exposure, env and every other field are preserved.
 */

const LAUNCHER_SEGMENTS = ["node_modules", "@sylphx", "pdf-reader-mcp", "bin", "pdf-reader-mcp.js"];
const DEFAULT_DESCRIPTION = "PDF 阅读：按页读取文本、渲染页面原图（数据手册精读用）";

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
  /** Absolute launcher path in use after this call (when known). */
  launcherPath?: string;
}

function resolvePiHomeDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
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

function candidateLaunchers(piHome: string): string[] {
  const out: string[] = [];
  const explicit = process.env.EDA_PDF_READER_MCP_BIN?.trim();
  if (explicit) out.push(explicit);

  // Packaged runtime: the node_modules that ships pi itself (<runtime>/agent/node_modules).
  const piBin = process.env.PI_BINARY?.trim();
  if (piBin) {
    const nm = findNodeModulesRoot(piBin);
    if (nm) out.push(path.join(nm, ...LAUNCHER_SEGMENTS));
  }

  // dev / release / repo-checkout layouts around pi-home and the server cwd.
  for (const base of [
    piHome,
    path.resolve(piHome, ".."),
    path.resolve(piHome, "..", ".."),
    process.cwd(),
    path.resolve(process.cwd(), ".."),
    path.resolve(process.cwd(), "..", ".."),
  ]) {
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

/**
 * Point `mcpServers.pdf_reader` at an absolute launcher path when the configured one cannot be
 * resolved. Never creates or rewrites an unparseable file, and never touches entries the user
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
  const args = Array.isArray(record.args) ? record.args : [];
  const first = typeof args[0] === "string" ? args[0] : "";
  // Only the bundled launcher is managed; anything else is a deliberate user choice.
  if (first && !/pdf-reader-mcp\.js$|anymd\.js$/i.test(first)) {
    return { changed: false, outcome: "custom" };
  }

  const cwd = typeof record.cwd === "string" && path.isAbsolute(record.cwd) ? record.cwd : "";
  if (first) {
    const resolved = path.isAbsolute(first) ? first : cwd ? path.resolve(cwd, first) : "";
    if (resolved && fileExists(resolved)) {
      return { changed: false, outcome: "already-usable", launcherPath: resolved };
    }
  }

  const launcher = candidateLaunchers(piHome).find(fileExists);
  if (!launcher) return { changed: false, outcome: "launcher-not-found" };

  servers.pdf_reader = {
    ...record,
    command: typeof record.command === "string" && record.command.trim() ? record.command : "node",
    args: [launcher, ...args.slice(1)],
    ...(record.exposure ? {} : { exposure: "direct" }),
    ...(record.description ? {} : { description: DEFAULT_DESCRIPTION }),
  };

  try {
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  } catch {
    return { changed: false, outcome: "unreadable" };
  }
  return { changed: true, outcome: "repaired", launcherPath: launcher };
}
