import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { TOOL_LABEL_ZH } from "@/lib/tool-labels";

const EDA_TOOLS_INDEX = path.resolve(
  import.meta.dir,
  "..",
  "..",
  "agent-assets",
  "extensions",
  "eda-tools",
  "index.ts",
);

type RegisteredTool = { label: string | null };

/**
 * Mirror of the parser used by v6-v4-roles-subsession.test.ts:
 * read `name:` inside `pi.registerTool({ ... })` blocks and grab the following `label:`.
 * Dynamic labels (ternary on AGENT_ROLE, e.g. submit_artifact) resolve to null.
 */
function parseRegisteredTools(): Map<string, RegisteredTool> {
  const lines = fs.readFileSync(EDA_TOOLS_INDEX, "utf8").split(/\r?\n/);
  const out = new Map<string, RegisteredTool>();
  for (let i = 0; i < lines.length; i++) {
    const nameMatch = lines[i].match(/^\s*name:\s*["'`]([a-z0-9_]+)["'`],/);
    if (!nameMatch) continue;
    const inRegisterTool = lines.slice(Math.max(0, i - 4), i).some((l) => l.includes("pi.registerTool"));
    if (!inRegisterTool) continue;

    let label: string | null = null;
    for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
      const m = lines[j].match(/^\s+label:\s*(.+)$/);
      if (!m) continue;
      const raw = m[1].trim().replace(/,$/, "");
      const literal = raw.match(/^"(.+)"$/);
      label = literal ? literal[1] : null;
      break;
    }
    out.set(nameMatch[1], { label });
  }

  // Also scan delegated submodule registrations invoked from index.ts (e.g. advisor/register.ts)
  const indexSrc = lines.join("\n");
  if (indexSrc.includes("registerAdvisor(pi")) {
    const extDir = path.dirname(EDA_TOOLS_INDEX);
    const advisorRegPath = path.join(extDir, "advisor", "register.ts");
    const advisorConstPath = path.join(extDir, "advisor", "constants.ts");
    if (fs.existsSync(advisorRegPath) && fs.existsSync(advisorConstPath)) {
      const constSrc = fs.readFileSync(advisorConstPath, "utf8");
      const constMatch = constSrc.match(/ADVISOR_TOOL_NAME\s*=\s*["'`]([a-z0-9_]+)["'`]/);
      const regLines = fs.readFileSync(advisorRegPath, "utf8").split(/\r?\n/);
      if (constMatch) {
        const advisorToolName = constMatch[1];
        for (let i = 0; i < regLines.length; i++) {
          if (!regLines[i].match(/^\s*name:\s*(?:ADVISOR_TOOL_NAME|["'`]eda_advisor["'`]),/)) continue;
          const inRegisterTool = regLines
            .slice(Math.max(0, i - 4), i)
            .some((l) => l.includes("pi.registerTool"));
          if (!inRegisterTool) continue;
          let label: string | null = null;
          for (let j = i + 1; j < Math.min(i + 8, regLines.length); j++) {
            const m = regLines[j].match(/^\s+label:\s*(.+)$/);
            if (!m) continue;
            const raw = m[1].trim().replace(/,$/, "");
            const literal = raw.match(/^"(.+)"$/);
            label = literal ? literal[1] : null;
            break;
          }
          out.set(advisorToolName, { label });
        }
      }
    }
  }

  return out;
}

describe("tool label zh mirror (lib/tool-labels.ts)", () => {
  const registered = parseRegisteredTools();

  test("parser sees the full eda-tools tool set", () => {
    expect(registered.size).toBeGreaterThanOrEqual(50);
  });

  test("every registered EDA tool has a zh label entry", () => {
    const missing = [...registered.keys()].filter((name) => !TOOL_LABEL_ZH[name]);
    expect(missing).toEqual([]);
  });

  test("static extension labels match the zh mirror", () => {
    const drifted = [...registered.entries()]
      .filter(([, tool]) => tool.label !== null)
      .filter(([name, tool]) => TOOL_LABEL_ZH[name] !== tool.label)
      .map(([name, tool]) => `${name}: ext="${tool.label}" ui="${TOOL_LABEL_ZH[name]}"`);
    expect(drifted).toEqual([]);
  });

  test("no stale entries for tools that no longer exist", () => {
    const stale = Object.keys(TOOL_LABEL_ZH).filter((name) => !registered.has(name));
    expect(stale).toEqual([]);
  });
});
