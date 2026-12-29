/**
 * Client-safe attachment metadata, prompt serialization, and chat-bubble parser.
 * (Zero `node:*`, zero `bun:*`, zero `next/server` imports.)
 */

export type AttachmentKind = "pdf" | "office" | "text" | "eda" | "archive" | "binary";

export interface UploadedAttachment {
  id: string;
  name: string;
  relPath: string;
  absPath: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  pageCount?: number;
  lineCount?: number;
  outline?: string[];
  extractedMdRelPath?: string;
  extractedMdAbsPath?: string;
  inlineExcerpt?: string;
  likelyScanned?: boolean;
  truncated?: boolean;
  extractor?: string;
}

export interface ParsedUserAttachmentChip {
  name: string;
  kind: AttachmentKind;
  relPath: string;
  sizeLabel?: string;
  pageCount?: number;
  lineCount?: number;
  extractedMdRelPath?: string;
  likelyScanned?: boolean;
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_COUNT = 6;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_FILE_COUNT = 8;

const TEXT_EXT_RE =
  /\.(?:md|markdown|txt|csv|tsv|json|ya?ml|toml|ini|cfg|conf|xml|svg|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rs|c|h|cc|cpp|hpp|go|java|sh|ps1|bat|sql|log|net|bom|cir|sp|spice)$/i;
const OFFICE_EXT_RE = /\.(?:docx|pptx|xlsx|xls|ods|epub)$/i;
const EDA_EXT_RE = /\.(?:eprj3?|esch|epcb|esym|efoo|sch|pcb|gbr|gtl|gbl|drl|step|stp|dxf)$/i;
const ARCHIVE_EXT_RE = /\.(?:zip|7z|rar|tar|gz|tgz)$/i;

export function classifyAttachmentKind(fileName: string, mimeType = ""): AttachmentKind {
  const lower = fileName.trim().toLowerCase();
  const mime = mimeType.trim().toLowerCase();
  if (lower.endsWith(".pdf") || mime === "application/pdf") return "pdf";
  if (OFFICE_EXT_RE.test(lower)) return "office";
  if (EDA_EXT_RE.test(lower)) return "eda";
  if (ARCHIVE_EXT_RE.test(lower)) return "archive";
  if (
    TEXT_EXT_RE.test(lower) ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml"
  ) {
    return "text";
  }
  return "binary";
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Fast O(N) base64 encoding for browser `File` objects (avoids O(N²) string concat).
 */
export function encodeFileToBase64(file: File): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
      reader.readAsDataURL(file);
    });
  }
  return file.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    const chunks: string[] = [];
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
    }
    return btoa(chunks.join(""));
  });
}

const ATTACHED_BLOCK_START = "<attached_files>";
const ATTACHED_BLOCK_END = "</attached_files>";
const META_HEADER_PREFIX = "<!-- attachments_meta:";
const META_HEADER_SUFFIX = " -->";

/**
 * Compose the outgoing user prompt with structured `<attached_files>` metadata
 * so EVERY agent role (including roles without MCP PDF tools like `orchestrator`,
 * `pcb_floorplan`, `script`, `audit`) can immediately read attached PDFs, Office
 * docs, BOMs, and text files without hitting HTTP 400 provider rejections.
 */
export function composeMessageWithAttachments(
  rawText: string,
  attachments: readonly UploadedAttachment[],
): string {
  const trimmed = rawText.trim();
  if (attachments.length === 0) return trimmed;

  const chipsMeta: ParsedUserAttachmentChip[] = attachments.map((a) => ({
    name: a.name,
    kind: a.kind,
    relPath: a.relPath,
    sizeLabel: formatAttachmentSize(a.size),
    ...(typeof a.pageCount === "number" ? { pageCount: a.pageCount } : {}),
    ...(typeof a.lineCount === "number" ? { lineCount: a.lineCount } : {}),
    ...(a.extractedMdRelPath ? { extractedMdRelPath: a.extractedMdRelPath } : {}),
    ...(a.likelyScanned ? { likelyScanned: true } : {}),
  }));

  const lines: string[] = [
    ATTACHED_BLOCK_START,
    `${META_HEADER_PREFIX}${JSON.stringify(chipsMeta)}${META_HEADER_SUFFIX}`,
    "用户附加了以下文件（已保存在当前工作区，可按路径直接读取）：",
  ];

  let inlineBudget = 8_000;

  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i]!;
    const metaBits: string[] = [a.kind.toUpperCase(), formatAttachmentSize(a.size)];
    if (typeof a.pageCount === "number" && a.pageCount > 0) {
      metaBits.push(`${a.pageCount} 页`);
    }
    if (typeof a.lineCount === "number" && a.lineCount > 0) {
      metaBits.push(`${a.lineCount} 行`);
    }
    if (a.likelyScanned) {
      metaBits.push("疑似扫描件/纯图PDF");
    }

    lines.push(`\n${i + 1}. **${a.name}** (${metaBits.join(" · ")})`);
    lines.push(`   - 原始路径: \`${a.relPath}\`（绝对路径: \`${a.absPath}\`）`);

    if (a.extractedMdRelPath) {
      lines.push(
        `   - 已自动提取文本/Markdown: \`${a.extractedMdRelPath}\`（任意角色均可直接用 \`read\` 工具读取${a.truncated ? "；文件较长，请按行分段 read" : ""}）`,
      );
    }

    if (a.kind === "pdf") {
      if (a.likelyScanned) {
        lines.push(
          "   - ⚠️ 提示: 该 PDF 文字层极少，疑似扫描件或纯图文档。若当前角色具备 `ocr_datasheet_pages` / `mcp__pdf_reader__inspect(operation='render_page')` / `eda_analyze_image` 请按页看图或 OCR；若无视觉/OCR 工具请转派具备 PDF/OCR 能力的子代理或在回复中告知用户。",
        );
      } else {
        lines.push(
          "   - 读取建议: 优先 `read` 上述已提取 Markdown 副本；如需查阅引脚图/原图表格且当前角色具备 `mcp__pdf_reader__read` / `inspect`，可直接读取原始 PDF 路径。",
        );
      }
    }

    if (a.outline && a.outline.length > 0) {
      lines.push(`   - 目录结构: ${a.outline.slice(0, 12).join(" | ")}`);
    }

    if (a.inlineExcerpt && inlineBudget > 300) {
      const slice = a.inlineExcerpt.slice(0, inlineBudget);
      inlineBudget -= slice.length;
      const truncatedNote =
        a.truncated || slice.length < a.inlineExcerpt.length
          ? "（仅内联前段预览，完整内容请 read 文件路径）"
          : "（全文内联）";
      lines.push(`   - 内容摘要${truncatedNote}:`);
      lines.push("```");
      lines.push(slice);
      lines.push("```");
    }
  }

  lines.push(ATTACHED_BLOCK_END);

  const block = lines.join("\n");
  if (!trimmed) {
    return `请查阅我附加的文件并告诉我关键信息或按需推进。\n\n${block}`;
  }
  return `${trimmed}\n\n${block}`;
}

/**
 * Extract clean attachment chips & visible user text from a persisted user message
 * so chat history renders sleek file pills instead of raw `<attached_files>` XML.
 */
export function parseAttachedFilesFromMessage(rawText: string): {
  bodyText: string;
  attachments: ParsedUserAttachmentChip[];
} {
  const start = rawText.indexOf(ATTACHED_BLOCK_START);
  if (start < 0) return { bodyText: rawText, attachments: [] };
  const end = rawText.indexOf(ATTACHED_BLOCK_END, start);
  if (end < 0) return { bodyText: rawText, attachments: [] };

  const block = rawText.slice(start + ATTACHED_BLOCK_START.length, end);
  let attachments: ParsedUserAttachmentChip[] = [];

  const metaStart = block.indexOf(META_HEADER_PREFIX);
  if (metaStart >= 0) {
    const metaEnd = block.indexOf(META_HEADER_SUFFIX, metaStart + META_HEADER_PREFIX.length);
    if (metaEnd > metaStart) {
      const jsonStr = block.slice(metaStart + META_HEADER_PREFIX.length, metaEnd).trim();
      try {
        const parsed = JSON.parse(jsonStr);
        if (Array.isArray(parsed)) {
          attachments = parsed.filter(
            (item): item is ParsedUserAttachmentChip =>
              Boolean(item && typeof item === "object" && typeof item.name === "string" && typeof item.relPath === "string"),
          );
        }
      } catch {
        // fall through to empty
      }
    }
  }

  if (attachments.length === 0) {
    return { bodyText: rawText, attachments: [] };
  }

  const before = rawText.slice(0, start).trimEnd();
  const after = rawText.slice(end + ATTACHED_BLOCK_END.length).trimStart();
  const bodyText = [before, after].filter(Boolean).join("\n\n");
  return { bodyText, attachments };
}
