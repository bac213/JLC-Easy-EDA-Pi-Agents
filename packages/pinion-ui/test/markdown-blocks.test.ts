import { describe, expect, test } from "bun:test";
import { splitMarkdownBlocks } from "@/lib/markdown-blocks";

describe("splitMarkdownBlocks (streaming Markdown block splitter)", () => {
  test("returns empty stable and active for empty input", () => {
    expect(splitMarkdownBlocks("")).toEqual({ stable: [], active: "" });
  });

  test("keeps a single in-progress paragraph in active", () => {
    expect(splitMarkdownBlocks("Hello world, still streaming")).toEqual({
      stable: [],
      active: "Hello world, still streaming",
    });
  });

  test("splits completed paragraphs into stable while keeping trailing paragraph active", () => {
    const src = "First paragraph.\n\nSecond paragraph.\n\nThird streaming";
    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual(["First paragraph.", "Second paragraph."]);
    expect(res.active).toBe("Third streaming");
  });

  test("does not finalize a block on trailing blank lines until next block begins", () => {
    const res = splitMarkdownBlocks("First paragraph.\n\n");
    expect(res.stable).toEqual([]);
    expect(res.active).toBe("First paragraph.\n\n");
  });

  test("never splits inside an unclosed triple-backtick code fence even across blank lines", () => {
    const src = [
      "Intro paragraph.",
      "",
      "```ts",
      "function add(a: number, b: number) {",
      "",
      "  return a + b;",
      "",
      "// still streaming",
    ].join("\n");

    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual(["Intro paragraph."]);
    expect(res.active).toContain("```ts");
    expect(res.active).toContain("// still streaming");
  });

  test("handles closed backtick and tilde fences and moves them to stable once followed", () => {
    const src = [
      "Before code.",
      "",
      "```python",
      "x = 1",
      "",
      "print(x)",
      "```",
      "",
      "~~~bash",
      "echo hi",
      "~~~",
      "",
      "After code",
    ].join("\n");

    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual([
      "Before code.",
      "```python\nx = 1\n\nprint(x)\n```",
      "~~~bash\necho hi\n~~~",
    ]);
    expect(res.active).toBe("After code");
  });

  test("keeps GFM tables intact without splitting rows", () => {
    const src = [
      "Summary:",
      "",
      "| Ref | Value | Footprint |",
      "| --- | --- | --- |",
      "| R1 | 10k | 0402 |",
      "| C1 | 100nF | 0402 |",
      "",
      "Next note",
    ].join("\n");

    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual([
      "Summary:",
      "| Ref | Value | Footprint |\n| --- | --- | --- |\n| R1 | 10k | 0402 |\n| C1 | 100nF | 0402 |",
    ]);
    expect(res.active).toBe("Next note");
  });

  test("keeps in-progress GFM table intact in active", () => {
    const src = "Intro\n\n| A | B |\n| - | - |\n| 1 | 2";
    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual(["Intro"]);
    expect(res.active).toBe("| A | B |\n| - | - |\n| 1 | 2");
  });

  test("keeps loose ordered lists and indented continuations merged so numbering never resets", () => {
    const src = [
      "1. First step",
      "",
      "   Indented detail for first step.",
      "",
      "2. Second step",
      "",
      "Closing paragraph",
    ].join("\n");

    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual([
      "1. First step\n\n   Indented detail for first step.\n\n2. Second step",
    ]);
    expect(res.active).toBe("Closing paragraph");
  });

  test("keeps multi-paragraph blockquotes merged", () => {
    const src = "> Quote line 1\n\n> Quote line 2\n\nNormal tail";
    const res = splitMarkdownBlocks(src);
    expect(res.stable).toEqual(["> Quote line 1\n\n> Quote line 2"]);
    expect(res.active).toBe("Normal tail");
  });

  test("stable block strings stay byte-for-byte identical as new tokens stream into later blocks", () => {
    const full =
      "# Title\n\nFirst paragraph with **bold**.\n\n```js\nconst a = 1;\n```\n\nFinal streaming line.";
    const seenStable: string[] = [];

    for (let len = 1; len <= full.length; len++) {
      const { stable } = splitMarkdownBlocks(full.slice(0, len));
      // Every previously finalized block must never mutate on later tokens.
      for (let i = 0; i < seenStable.length; i++) {
        expect(stable[i]).toBe(seenStable[i]);
      }
      for (let i = seenStable.length; i < stable.length; i++) {
        seenStable.push(stable[i]!);
      }
    }

    expect(seenStable).toEqual([
      "# Title",
      "First paragraph with **bold**.",
      "```js\nconst a = 1;\n```",
    ]);
  });
});
