import type { ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { compactJson, isAlreadyOffloadedJsonText, maybeOffloadToolText } from "../offload";
import { buildPdfReadRedirectText, type EdaToolRuntime, looksLikePdfBinaryText } from "./runtime";

export function handleToolResultOffload(
  rt: EdaToolRuntime,
  event: ToolResultEvent,
  ctx: ExtensionContext,
): ToolResultEventResult | undefined {
  const blocks = Array.isArray(event.content) ? event.content : [];
  const sessionId = rt.resolveLiveSessionId(ctx);

  // 0.4 PDF guard (runs before any offloading): built-in `read` on a .pdf datasheet returns binary
  // decoded as text. Replace the whole result with an actionable redirect and flag it as an error.
  if (event.toolName === "read") {
    const hasPdfBinary = blocks.some(
      (b) => b?.type === "text" && typeof b.text === "string" && looksLikePdfBinaryText(b.text),
    );
    if (hasPdfBinary) {
      const input = (event as { input?: unknown }).input as Record<string, unknown> | undefined;
      const rawPath =
        typeof input?.path === "string"
          ? input.path
          : typeof input?.file_path === "string"
            ? input.file_path
            : null;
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
