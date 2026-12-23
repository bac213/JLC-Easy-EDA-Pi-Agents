/**
 * Top-level Markdown block splitter for streaming responses.
 *
 * Splits an in-progress Markdown document into:
 * - `stable`: completed top-level blocks whose Markdown syntax is closed and
 *   will not change as further tokens stream in (each can be React.memo-cached
 *   so earlier paragraphs, tables, and code blocks are never re-parsed).
 * - `active`: the single trailing block still receiving tokens (always keeps
 *   any unclosed fenced code block, table, or list continuation intact so
 *   rendering never breaks mid-token).
 */

export interface SplitMarkdownBlocks {
  stable: string[];
  active: string;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLANK_LINE_RE = /^[ \t]*$/;
const INDENTED_CONT_RE = /^(?: {2,}|\t)/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])[ \t]+/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;

interface FenceState {
  char: "`" | "~";
  len: number;
}

function matchFenceOpen(line: string): FenceState | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const rest = m[2] ?? "";
  const char = marker[0] as "`" | "~";
  // CommonMark: info string for backtick fences cannot contain backticks.
  if (char === "`" && rest.includes("`")) return null;
  return { char, len: marker.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const trimmed = line.replace(/^ {0,3}/, "").replace(/[ \t]*$/, "");
  if (trimmed.length < fence.len) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.char) return false;
  }
  return true;
}

function blockEndsWithList(lines: readonly string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (BLANK_LINE_RE.test(l)) continue;
    if (LIST_ITEM_RE.test(l)) return true;
    if (INDENTED_CONT_RE.test(l)) continue;
    return false;
  }
  return false;
}

function blockEndsWithQuote(lines: readonly string[]): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (BLANK_LINE_RE.test(l)) continue;
    return BLOCKQUOTE_RE.test(l);
  }
  return false;
}

/**
 * Split streaming Markdown into immutable completed `stable` blocks and one
 * mutable trailing `active` block.
 *
 * Guarantees:
 * - Unclosed fenced code blocks (``` or ~~~) NEVER split and stay in `active`.
 * - GFM tables (contiguous lines without blank lines) NEVER split mid-table.
 * - Loose lists, indented list continuations, and multi-paragraph blockquotes
 *   stay merged so numbering/indentation never resets across `<ReactMarkdown>`
 *   boundaries.
 * - A block only moves to `stable` once at least one blank line AND a safe
 *   following non-blank line have arrived (so trailing whitespace or a Setext
 *   underline never splits prematurely).
 */
export function splitMarkdownBlocks(source: string): SplitMarkdownBlocks {
  if (!source) return { stable: [], active: "" };

  const lines = source.split("\n");
  const stable: string[] = [];
  let current: string[] = [];
  let pendingBlanks: string[] = [];
  let fence: FenceState | null = null;
  let currentHasNonBlank = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fence) {
      current.push(line);
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      if (currentHasNonBlank) {
        pendingBlanks.push(line);
      } else {
        current.push(line);
      }
      continue;
    }

    // Non-blank line outside any open fence.
    if (pendingBlanks.length > 0) {
      const keepTogether =
        INDENTED_CONT_RE.test(line) ||
        SETEXT_UNDERLINE_RE.test(line) ||
        (LIST_ITEM_RE.test(line) && blockEndsWithList(current)) ||
        (BLOCKQUOTE_RE.test(line) && blockEndsWithQuote(current));

      if (keepTogether) {
        current.push(...pendingBlanks, line);
      } else {
        stable.push(current.join("\n"));
        current = [line];
      }
      pendingBlanks = [];
    } else {
      current.push(line);
    }

    currentHasNonBlank = true;
    const opened = matchFenceOpen(line);
    if (opened) {
      fence = opened;
    }
  }

  if (pendingBlanks.length > 0) {
    current.push(...pendingBlanks);
  }

  return {
    stable,
    active: current.join("\n"),
  };
}
