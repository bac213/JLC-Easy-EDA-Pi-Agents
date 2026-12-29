/**
 * Server-side session file attachment persistence & native PDF/Office extraction.
 *
 * Saves user-uploaded files safely inside `<sessionCwd>/.eda-agent/uploads/`
 * and uses the bundled native Rust `anymd` binary (zero Node.js dependency!)
 * to extract PDF/DOCX/XLSX/PPTX outlines + Markdown companions so EVERY agent
 * role (including `orchestrator`, `pcb_floorplan`, `script`, `audit`) can read
 * them immediately via standard `read`.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  classifyAttachmentKind,
  MAX_FILE_BYTES,
  type UploadedAttachment,
} from "./attachments";

const execFileAsync = promisify(execFile);

const UPLOADS_REL_DIR = ".eda-agent/uploads";
const MAX_INLINE_EXCERPT_CHARS = 5_500;
const MAX_PREVIEW_EXCERPT_CHARS = 1_400;
const MAX_EXTRACTED_MD_BYTES = 400 * 1024;
const PDF_EXTRACT_MAX_PAGES = 60;

const ANYMD_PLATFORMS: Record<string, string> = {
  "darwin-arm64": "darwin-arm64",
  "darwin-x64": "darwin-x64",
  "linux-x64": "linux-x64-gnu",
  "linux-arm64": "linux-arm64-gnu",
  "win32-x64": "win32-x64-msvc",
};

function resolvePiHomeDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (configured) return configured;
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function findBundledAnymdBinary(): { command: string; prefixArgs: string[]; label: string } | null {
  const explicit = process.env.EDA_PDF_READER_MCP_BIN?.trim();
  if (explicit && fs.existsSync(/*turbopackIgnore: true*/ explicit)) {
    if (/\.(m?js|cjs)$/i.test(explicit)) {
      return { command: process.execPath, prefixArgs: [explicit], label: "anymd-js" };
    }
    return { command: explicit, prefixArgs: [], label: "anymd-native" };
  }

  const piHome = resolvePiHomeDir();
  const platKey = ANYMD_PLATFORMS[`${process.platform}-${process.arch}`];
  const exe = process.platform === "win32" ? "anymd.exe" : "anymd";
  const bases = [
    piHome,
    path.resolve(/*turbopackIgnore: true*/ piHome, ".."),
    path.resolve(/*turbopackIgnore: true*/ piHome, "..", ".."),
    process.cwd(),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), ".."),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", ".."),
  ];

  // 1. Prefer native Rust anymd executable (handles direct & Bun `.bun/` store layouts)
  if (platKey) {
    const pkgName = `anymd-${platKey}`;
    for (const base of bases) {
      const direct = path.join(/*turbopackIgnore: true*/ base, "node_modules", "@sylphx", pkgName, exe);
      if (fs.existsSync(/*turbopackIgnore: true*/ direct)) {
        return { command: direct, prefixArgs: [], label: "anymd-native" };
      }
      // Bun workspace `.bun/@sylphx+anymd-<plat>@.../node_modules/@sylphx/anymd-<plat>/anymd.exe`
      const bunStore = path.join(/*turbopackIgnore: true*/ base, "node_modules", ".bun");
      if (fs.existsSync(/*turbopackIgnore: true*/ bunStore)) {
        try {
          for (const ent of fs.readdirSync(/*turbopackIgnore: true*/ bunStore)) {
            if (!ent.startsWith(`@sylphx+${pkgName}@`)) continue;
            const nested = path.join(/*turbopackIgnore: true*/ bunStore, ent, "node_modules", "@sylphx", pkgName, exe);
            if (fs.existsSync(/*turbopackIgnore: true*/ nested)) {
              return { command: nested, prefixArgs: [], label: "anymd-native" };
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  // 2. Fallback to JS launcher via Bun (`process.execPath`)
  for (const base of bases) {
    const jsPath = path.join(
      /*turbopackIgnore: true*/ base,
      "node_modules",
      "@sylphx",
      "pdf-reader-mcp",
      "bin",
      "pdf-reader-mcp.js",
    );
    if (fs.existsSync(/*turbopackIgnore: true*/ jsPath)) {
      return { command: process.execPath, prefixArgs: [jsPath], label: "anymd-js" };
    }
  }

  return null;
}

/**
 * Sanitize an uploaded filename safely across Windows/macOS/Linux without path escape.
 */
export function sanitizeUploadFilename(rawName: string): string {
  const base = path.basename(rawName.replace(/\\/g, "/")).trim();
  const ext = path.extname(base).replace(/[^A-Za-z0-9.]/g, "").slice(0, 16);
  const stem = base
    .slice(0, base.length - path.extname(base).length)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 80);
  return `${stem || "attachment"}${ext}`;
}

/**
 * Fast pure-byte PDF page count fallback when outline has no page numbers.
 */
export function countPdfPagesFallback(buf: Buffer): number | undefined {
  const text = buf.toString("latin1");
  // Look for `/Type /Page` (not `/Type /Pages`)
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  if (matches && matches.length > 0) return matches.length;
  const countMatches = [...text.matchAll(/\/Count\s+(\d{1,5})\b/g)].map((m) => Number(m[1]));
  if (countMatches.length > 0) return Math.max(...countMatches);
  return undefined;
}

interface AnymdOutlineNode {
  title?: string;
  level?: number;
  from?: number;
  to?: number;
}

async function extractWithAnymd(opts: {
  absPath: string;
  extractedMdAbsPath: string;
  kind: "pdf" | "office";
  rawBuf: Buffer;
}): Promise<{
  pageCount?: number;
  outline?: string[];
  extractedText?: string;
  extractedSaved: boolean;
  likelyScanned?: boolean;
  truncated?: boolean;
  extractor?: string;
}> {
  const bin = findBundledAnymdBinary();
  let pageCount: number | undefined;
  const outline: string[] = [];

  if (bin) {
    // 1. Extract outline + page range cleanly
    try {
      const { stdout } = await execFileAsync(
        bin.command,
        [...bin.prefixArgs, "outline", opts.absPath, "--format", "json"],
        { timeout: 8_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      );
      const parsed = JSON.parse(stdout) as { nodes?: AnymdOutlineNode[]; pages?: number };
      if (typeof parsed.pages === "number" && parsed.pages > 0) {
        pageCount = parsed.pages;
      }
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      let maxPage = pageCount ?? 0;
      const seen = new Set<string>();
      for (const n of nodes) {
        if (typeof n.to === "number" && n.to > maxPage) maxPage = n.to;
        else if (typeof n.from === "number" && n.from > maxPage) maxPage = n.from;
        if (outline.length >= 16) continue;
        const level = n.level ?? 1;
        if (level < 1 || level > 2) continue;
        const title = (n.title ?? "").trim().replace(/\s+/g, " ").slice(0, 72);
        if (!title) continue;
        const pg =
          typeof n.from === "number"
            ? typeof n.to === "number" && n.to > n.from
              ? `p.${n.from}-${n.to}`
              : `p.${n.from}`
            : "";
        const item = pg ? `${pg} ${title}` : title;
        if (seen.has(item)) continue;
        seen.add(item);
        outline.push(item);
      }
      if (maxPage > 0) pageCount = maxPage;
    } catch {
      // Outline is optional; continue to markdown conversion
    }

    if (!pageCount && opts.kind === "pdf") {
      pageCount = countPdfPagesFallback(opts.rawBuf);
    }

    // 2. Convert document -> clean Markdown sidecar readable by EVERY agent role's `read`
    try {
      const pageLimitArgs =
        opts.kind === "pdf" && (!pageCount || pageCount > PDF_EXTRACT_MAX_PAGES)
          ? ["--pages", `1-${PDF_EXTRACT_MAX_PAGES}`]
          : [];
      const args = [
        ...bin.prefixArgs,
        opts.absPath,
        "--images",
        "none",
        ...pageLimitArgs,
        "-o",
        opts.extractedMdAbsPath,
      ];
      await execFileAsync(bin.command, args, {
        timeout: 15_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      });

      if (fs.existsSync(/*turbopackIgnore: true*/ opts.extractedMdAbsPath)) {
        const stat = fs.statSync(/*turbopackIgnore: true*/ opts.extractedMdAbsPath);
        let rawMd = await fsp.readFile(/*turbopackIgnore: true*/ opts.extractedMdAbsPath, "utf8");
        let truncated = Boolean(
          opts.kind === "pdf" && pageCount && pageCount > PDF_EXTRACT_MAX_PAGES,
        );
        if (stat.size > MAX_EXTRACTED_MD_BYTES) {
          rawMd =
            rawMd.slice(0, MAX_EXTRACTED_MD_BYTES) +
            "\n\n<!-- truncated at 400 KB; use mcp__pdf_reader__read for later pages -->\n";
          await fsp.writeFile(/*turbopackIgnore: true*/ opts.extractedMdAbsPath, rawMd, "utf8");
          truncated = true;
        }
        const trimmed = rawMd.trim();
        const nonWsChars = trimmed.replace(/\s+/g, "").length;
        const checkedPages = Math.max(1, Math.min(pageCount ?? 1, PDF_EXTRACT_MAX_PAGES));
        const likelyScanned = opts.kind === "pdf" && nonWsChars / checkedPages < 40;

        return {
          ...(pageCount ? { pageCount } : {}),
          ...(outline.length ? { outline } : {}),
          extractedText: trimmed,
          extractedSaved: true,
          ...(likelyScanned ? { likelyScanned: true } : {}),
          ...(truncated ? { truncated: true } : {}),
          extractor: bin.label,
        };
      }
    } catch {
      // Fall through cleanly — original PDF is still saved and accessible!
    }
  }

  if (!pageCount && opts.kind === "pdf") {
    pageCount = countPdfPagesFallback(opts.rawBuf);
  }
  return {
    ...(pageCount ? { pageCount } : {}),
    ...(outline.length ? { outline } : {}),
    extractedSaved: false,
  };
}

/**
 * Persist an uploaded file inside `<sessionCwd>/.eda-agent/uploads/` and extract
 * structured preview / PDF Markdown companion when applicable.
 */
export async function saveAndAnalyzeSessionAttachment(
  sessionCwd: string,
  input: { name: string; mimeType?: string; bytes: Uint8Array | Buffer },
): Promise<UploadedAttachment> {
  const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
  if (buf.length === 0) {
    throw new Error("不能上传空文件");
  }
  if (buf.length > MAX_FILE_BYTES) {
    throw new Error(
      `文件过大（${(buf.length / (1024 * 1024)).toFixed(1)} MB），单个附件上限为 ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB`,
    );
  }

  const rootAbs = path.resolve(sessionCwd);
  const uploadsAbs = path.resolve(rootAbs, ".eda-agent", "uploads");
  await fsp.mkdir(/*turbopackIgnore: true*/ uploadsAbs, { recursive: true });

  const safeName = sanitizeUploadFilename(input.name || "attachment");
  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length);

  // Deduplicate cleanly without overwriting an earlier distinct file
  let finalName = safeName;
  let targetAbs = path.resolve(uploadsAbs, finalName);
  if (fs.existsSync(/*turbopackIgnore: true*/ targetAbs)) {
    const existingBuf = await fsp.readFile(/*turbopackIgnore: true*/ targetAbs).catch(() => null);
    const sameContent = existingBuf && existingBuf.length === buf.length && existingBuf.equals(buf);
    if (!sameContent) {
      const suffix = crypto.randomBytes(3).toString("hex");
      finalName = `${stem}_${suffix}${ext}`;
      targetAbs = path.resolve(uploadsAbs, finalName);
    }
  }

  // Containment check (defense in depth)
  const relFromUploads = path.relative(uploadsAbs, targetAbs);
  if (relFromUploads.startsWith("..") || path.isAbsolute(relFromUploads)) {
    throw new Error("非法附件文件名");
  }

  await fsp.writeFile(/*turbopackIgnore: true*/ targetAbs, buf);

  const relPath = `${UPLOADS_REL_DIR}/${finalName}`;
  const mimeType = (input.mimeType ?? "").trim() || "application/octet-stream";
  const kind = classifyAttachmentKind(finalName, mimeType);
  const id = `att_${crypto.randomBytes(6).toString("hex")}`;

  const result: UploadedAttachment = {
    id,
    name: finalName,
    relPath,
    absPath: targetAbs.replace(/\\/g, "/"),
    mimeType,
    size: buf.length,
    kind,
  };

  if (kind === "pdf" || kind === "office") {
    const mdName = `${finalName}.extracted.md`;
    const mdAbs = path.resolve(uploadsAbs, mdName);
    const extracted = await extractWithAnymd({
      absPath: targetAbs,
      extractedMdAbsPath: mdAbs,
      kind,
      rawBuf: buf,
    });
    if (extracted.pageCount) result.pageCount = extracted.pageCount;
    if (extracted.outline?.length) result.outline = extracted.outline;
    if (extracted.extractor) result.extractor = extracted.extractor;
    if (extracted.likelyScanned) result.likelyScanned = true;
    if (extracted.extractedSaved) {
      result.extractedMdRelPath = `${UPLOADS_REL_DIR}/${mdName}`;
      result.extractedMdAbsPath = mdAbs.replace(/\\/g, "/");
      const text = extracted.extractedText ?? "";
      if (text.length > 0) {
        if (text.length <= MAX_INLINE_EXCERPT_CHARS && !extracted.truncated) {
          result.inlineExcerpt = text;
        } else {
          result.inlineExcerpt = text.slice(0, MAX_PREVIEW_EXCERPT_CHARS);
          result.truncated = true;
        }
      }
    }
    return result;
  }

  if (kind === "text" && buf.length <= 5 * 1024 * 1024) {
    const text = buf.toString("utf8");
    // Guard against mislabelled binary files containing NUL bytes
    if (!text.includes("\u0000")) {
      result.lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length;
      if (text.length <= MAX_INLINE_EXCERPT_CHARS) {
        result.inlineExcerpt = text;
      } else {
        result.inlineExcerpt = text.slice(0, MAX_PREVIEW_EXCERPT_CHARS);
        result.truncated = true;
      }
    }
  }

  return result;
}
