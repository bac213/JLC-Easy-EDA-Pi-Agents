import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { compactJson, isAlreadyOffloadedJsonText, maybeOffloadToolText } from "../offload";
import { buildPdfReadRedirectText, type EdaToolRuntime, looksLikePdfBinaryText } from "./runtime";

const HIDDEN_SENSITIVE_NAMES = new Set([
  ".control-secret",
  "auth.json",
  "tools-config.json",
  ".env",
  ".env.local",
]);

function tryAutoListReadDirectory(rawPath: string | null, cwd: string): string | null {
  if (!rawPath || !rawPath.trim()) return null;
  const resolved = path.isAbsolute(rawPath.trim()) ? path.resolve(rawPath.trim()) : path.resolve(cwd, rawPath.trim());
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
    const dirents = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((d) => !HIDDEN_SENSITIVE_NAMES.has(d.name.toLowerCase()))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    const MAX_ENTRIES = 80;
    const shown = dirents.slice(0, MAX_ENTRIES).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
    const displayPath = resolved.replace(/\\/g, "/");
    const body =
      shown.length > 0
        ? shown.join("\n") + (dirents.length > MAX_ENTRIES ? `\n...（共 ${dirents.length} 项，已截断前 ${MAX_ENTRIES} 项）` : "")
        : "(空目录)";
    return `[提示] 目标路径是目录而非文件，已自动列出目录内容（后续查目录请直接调用 ls 工具）：\n目录: ${displayPath}\n${body}`;
  } catch {
    return null;
  }
}

export function handleToolResultOffload(
  rt: EdaToolRuntime,
  event: ToolResultEvent,
  ctx: ExtensionContext,
): ToolResultEventResult | undefined {
  const blocks = Array.isArray(event.content) ? event.content : [];
  const sessionId = rt.resolveLiveSessionId(ctx);

  // 0.4 PDF guard + EISDIR auto-list fallback for built-in `read`:
  // - On .pdf binary decoded as text: replace with actionable redirect and flag as error.
  // - On EISDIR (agent accidentally passed a directory path to `read`): auto-list directory cleanly
  //   so a wasted error turn is avoided and guide the model to use `ls`.
  if (event.toolName === "read") {
    const input = (event as { input?: unknown }).input as Record<string, unknown> | undefined;
    const rawPath =
      typeof input?.path === "string"
        ? input.path
        : typeof input?.file_path === "string"
          ? input.file_path
          : null;
    if (event.isError) {
      const hasEisdir = blocks.some(
        (b) => b?.type === "text" && typeof b.text === "string" && /EISDIR/i.test(b.text),
      );
      if (hasEisdir) {
        const listed = tryAutoListReadDirectory(rawPath, ctx.cwd);
        if (listed) {
          return {
            content: [{ type: "text" as const, text: listed }],
            isError: false,
          };
        }
      }
    }
    const hasPdfBinary = blocks.some(
      (b) => b?.type === "text" && typeof b.text === "string" && looksLikePdfBinaryText(b.text),
    );
    if (hasPdfBinary) {
      return {
        content: [{ type: "text" as const, text: buildPdfReadRedirectText(rawPath) }],
        isError: true,
      };
    }
  }

  // Keep the per-block continuation visible even on a large wiring receipt.
  if (rt.script && event.toolName === "eda_sch_connect" && (event.details as { block?: unknown })?.block) return;
  // Guard against double-offloading when any block already carries an `_offloaded` receipt
  if (blocks.some((b) => b?.type === "text" && typeof b.text === "string" && isAlreadyOffloadedJsonText(b.text))) {
    return;
  }

  const hasNonText = blocks.some((b) => b?.type !== "text");
  let changed = false;
  let textOffloadedToYaml = false;
  let combinedOriginalText = "";
  let nextBlocks: typeof blocks = blocks;

  if (blocks.length > 0 && !hasNonText) {
    combinedOriginalText = blocks
      .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
      .join("\n");
    const offloaded = maybeOffloadToolText({
      cwd: ctx.cwd,
      sessionId,
      toolName: event.toolName,
      text: combinedOriginalText,
      isError: event.isError,
    });
    if (offloaded) {
      nextBlocks = [{ type: "text" as const, text: offloaded.replacementText }];
      changed = true;
      if (offloaded.receipt) textOffloadedToYaml = true;
    }
  } else if (blocks.length > 0 && hasNonText) {
    // Preserve exact interleaving of text and image blocks (e.g. text A, image A, text B, image B)
    const rebuilt: typeof blocks = [];
    for (const block of blocks) {
      if (block?.type === "text" && typeof block.text === "string") {
        const offloaded = maybeOffloadToolText({
          cwd: ctx.cwd,
          sessionId,
          toolName: event.toolName,
          text: block.text,
          isError: event.isError,
        });
        if (offloaded) {
          rebuilt.push({ type: "text" as const, text: offloaded.replacementText });
          changed = true;
          if (offloaded.receipt) textOffloadedToYaml = true;
        } else {
          rebuilt.push(block);
        }
      } else {
        rebuilt.push(block);
      }
    }
    nextBlocks = rebuilt;
  }

  // Independently evaluate oversized MCP structuredContent (even if text was compactedOnly or separately offloaded!)
  const structured = (event as { structuredContent?: unknown }).structuredContent;
  if (structured !== undefined && structured !== null) {
    const structuredText = compactJson(structured);
    // Skip only when structuredContent is identical to text that was already archived to YAML
    let duplicatesOffloadedText = false;
    if (textOffloadedToYaml && combinedOriginalText.trim().startsWith("{")) {
      try {
        duplicatesOffloadedText = compactJson(JSON.parse(combinedOriginalText)) === structuredText;
      } catch {
        duplicatesOffloadedText = false;
      }
    }
    if (!duplicatesOffloadedText) {
      const offloaded = maybeOffloadToolText({
        cwd: ctx.cwd,
        sessionId,
        toolName: event.toolName,
        text: structuredText,
        isError: event.isError,
      });
      if (offloaded && offloaded.receipt) {
        nextBlocks = [...nextBlocks, { type: "text" as const, text: offloaded.replacementText }];
        changed = true;
      }
    }
  }

  if (!changed) return;
  return { content: nextBlocks };
}
