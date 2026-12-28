import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "@/lib/db/schema";
import {
  buildProjectAuditBundle,
  buildSessionAuditBundle,
  computeOpsLedgerEntryHash,
  OPS_LEDGER_GENESIS,
  OPS_LEDGER_SCHEMA,
  sha256Hex,
  verifyOpsLedgerText,
  type OpsLedgerEntry,
} from "@/lib/audit/bundle";
import { buildZip, parseZip } from "@/lib/audit/zip";
import { projectAuditExportUrl, sessionAuditExportUrl } from "@/lib/audit/export-urls";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
// Pad valid base64 PNG comment or repeat enough chars to exceed 256-char extraction threshold
const LARGE_IMG_B64 = Buffer.concat([
  Buffer.from(TINY_PNG_B64, "base64"),
  Buffer.alloc(320, 0x41),
]).toString("base64");

function makeTestDb() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT 'New session',
      cwd TEXT NOT NULL,
      parent_session_id TEXT,
      design_domain TEXT,
      agent_role TEXT,
      target_page TEXT,
      provider TEXT,
      model_id TEXT,
      thinking_level TEXT,
      pi_session_id TEXT,
      pi_session_file TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_turn_ms INTEGER
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return { sqlite, db: drizzle(sqlite, { schema }) };
}

function makeLedgerEntry(
  seq: number,
  prevHash: string,
  overrides: Partial<Omit<OpsLedgerEntry, "seq" | "prev_hash" | "entry_hash" | "schema">>,
): OpsLedgerEntry {
  const base: Omit<OpsLedgerEntry, "entry_hash"> = {
    schema: OPS_LEDGER_SCHEMA,
    seq,
    ts: overrides.ts ?? new Date(1798400000000 + seq * 1000).toISOString(),
    trace_id: overrides.trace_id ?? `op_${seq}`,
    session_id: overrides.session_id ?? "sess-child-rev",
    role: overrides.role ?? "pcb_review",
    module_id: overrides.module_id ?? null,
    dispatch_epoch: overrides.dispatch_epoch ?? 1,
    method: overrides.method ?? "POST",
    endpoint: overrides.endpoint ?? "/api/eda/pcb/dfm",
    category: overrides.category ?? "pcb_verify",
    mutating: overrides.mutating ?? false,
    status: overrides.status ?? 200,
    ok: overrides.ok ?? true,
    duration_ms: overrides.duration_ms ?? 45,
    request: overrides.request ?? { material: "FR4" },
    response_summary: overrides.response_summary ?? { ok: true, verdict: "pass", blocker_count: 0 },
    response_sha256: overrides.response_sha256 ?? sha256Hex(`resp_${seq}`),
    prev_hash: prevHash,
  };
  return {
    ...base,
    entry_hash: computeOpsLedgerEntryHash(prevHash, base),
  };
}

describe("pure TS ZIP round-trip & CRC32 integrity", () => {
  test("packs & parses UTF-8 Chinese paths, Deflate & Store, and detects corruption", () => {
    const zipBuf = buildZip([
      { path: "manifest.json", data: JSON.stringify({ hello: "world", repeat: "x".repeat(500) }) },
      { path: "中文目录/测试报告.txt", data: "可审计可复现内容" },
      { path: "media/demo.png", data: Buffer.from(TINY_PNG_B64, "base64"), store: true },
    ]);
    const parsed = parseZip(zipBuf);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]!.path).toBe("manifest.json");
    expect(parsed[0]!.compressionMethod).toBe(8);
    expect(parsed[1]!.path).toBe("中文目录/测试报告.txt");
    expect(parsed[1]!.data.toString("utf8")).toBe("可审计可复现内容");
    expect(parsed[2]!.compressionMethod).toBe(0);

    // Flip 1 byte in stored PNG payload -> CRC32 mismatch
    const corrupted = Buffer.from(zipBuf);
    const pngIdx = corrupted.indexOf(Buffer.from(TINY_PNG_B64, "base64"));
    expect(pngIdx).toBeGreaterThan(0);
    corrupted[pngIdx + 2] ^= 0xff;
    expect(() => parseZip(corrupted)).toThrow(/CRC32 mismatch/);
  });
});

describe("ops-ledger SHA-256 hash-chain verifier", () => {
  test("validates valid chain and detects payload tampering", () => {
    const e1 = makeLedgerEntry(1, OPS_LEDGER_GENESIS, {
      endpoint: "/api/eda/pcb/patch",
      category: "pcb_land",
      mutating: true,
      request: { action: "apply", patch: { label: "land-1" } },
      response_summary: { ok: true, checkpoint_id: "chk_001" },
    });
    const e2 = makeLedgerEntry(2, e1.entry_hash, {
      endpoint: "/api/eda/pcb/dfm",
      category: "pcb_verify",
      mutating: false,
    });

    const raw = `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n`;
    const okRes = verifyOpsLedgerText(raw);
    expect(okRes.verification.valid).toBe(true);
    expect(okRes.verification.entry_count).toBe(2);
    expect(okRes.verification.tail_hash).toBe(e2.entry_hash);

    const tampered = raw.replace('"chk_001"', '"chk_999"');
    const badRes = verifyOpsLedgerText(tampered);
    expect(badRes.verification.valid).toBe(false);
    expect(badRes.verification.broken_seq).toBe(1);
  });
});

describe("session-tree & project Audit & Repro Bundle builder", () => {
  test("builds tamper-evident ZIP with sub-session tree, secret redaction, media extraction, XSS-safe HTML & ledger", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-audit-bundle-"));
    const piHome = path.join(tmpRoot, "pi-home");
    const wsDir = path.join(tmpRoot, "ws-clock");
    fs.mkdirSync(path.join(piHome, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".eda-agent", "history"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".eda-agent", "modules", "T1-power"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".eda-agent", "renders"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".eda-agent", "datasheets"), { recursive: true });

    try {
      fs.writeFileSync(
        path.join(wsDir, ".eda-project.json"),
        JSON.stringify({ name: "SmartClock-V2" }),
        "utf8",
      );
      fs.writeFileSync(path.join(wsDir, ".eda-agent", "plan.yaml"), "project: SmartClock-V2\n", "utf8");
      fs.writeFileSync(
        path.join(wsDir, ".eda-agent", "modules", "T1-power", "circuit.yaml"),
        "module: T1-power\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(wsDir, ".eda-agent", "renders", "board-top.png"),
        Buffer.from(TINY_PNG_B64, "base64"),
      );
      fs.writeFileSync(
        path.join(wsDir, ".eda-agent", "datasheets", "STM32.pdf"),
        Buffer.from("%PDF-1.4 fake datasheet content"),
      );

      // Write valid daemon ops-ledger.jsonl
      const e1 = makeLedgerEntry(1, OPS_LEDGER_GENESIS, {
        session_id: "sess-parent",
        role: "pcb_floorplan",
        endpoint: "/api/eda/pcb/tools/run",
        category: "pcb_micro",
        mutating: true,
        request: { mode: "tool", tool_id: "pour.gnd_plane", apply: true, api_key: "sk-super-secret-value" },
        response_summary: { ok: true, applied: true },
      });
      const e2 = makeLedgerEntry(2, e1.entry_hash, {
        session_id: "sess-child-rev",
        role: "pcb_review",
        endpoint: "/api/eda/pcb/dfm",
        category: "pcb_verify",
        mutating: false,
        request: { material: "FR4" },
        response_summary: { ok: true, verdict: "pass", blocker_count: 0 },
      });
      fs.writeFileSync(
        path.join(wsDir, ".eda-agent", "history", "ops-ledger.jsonl"),
        `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n`,
        "utf8",
      );

      // Parent & child Pi transcripts (include secret, XSS payload, CoT breaker, soft error, embedded PNG)
      const parentFile = path.join(piHome, "sessions", "2026-12-28_parent-uuid.jsonl");
      fs.writeFileSync(
        parentFile,
        [
          JSON.stringify({ type: "session", id: "parent-uuid", cwd: wsDir, timestamp: 1798400000000 }),
          JSON.stringify({
            type: "message",
            timestamp: 1798400000500,
            message: {
              role: "user",
              timestamp: 1798400000500,
              content: "请完成 SmartClock-V2 布板 </script><img onerror=alert(1)> Bearer abcdef1234567890SECRETTOKEN",
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: 1798400001000,
            message: {
              role: "assistant",
              timestamp: 1798400001000,
              provider: "anthropic",
              model: "claude-sonnet",
              stopReason: "toolUse",
              durationMs: 1200,
              usage: { input: 1000, cacheRead: 3000, cacheWrite: 200, output: 400, totalTokens: 4600, cost: { total: 0.02 } },
              content: [
                { type: "thinking", thinking: "先检查板框和电源模块" },
                {
                  type: "toolCall",
                  id: "tc_1",
                  name: "eda_pcb_tool_run",
                  arguments: { mode: "tool", tool_id: "pour.gnd_plane", apply: true, token: "secret_tok_999" },
                },
              ],
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: 1798400001500,
            message: {
              role: "toolResult",
              timestamp: 1798400001500,
              toolCallId: "tc_1",
              toolName: "eda_pcb_tool_run",
              isError: false,
              content: [
                { type: "text", text: JSON.stringify({ ok: true, applied: true }) },
                { type: "image", mimeType: "image/png", data: LARGE_IMG_B64 },
              ],
            },
          }),
          JSON.stringify({
            type: "custom_message",
            customType: "eda.cot.circuit_breaker",
            timestamp: 1798400001800,
            content: "CoT exceeded 32k tokens",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const childFile = path.join(piHome, "sessions", "2026-12-28_child-uuid.jsonl");
      fs.writeFileSync(
        childFile,
        [
          JSON.stringify({ type: "session", id: "child-uuid", cwd: wsDir, timestamp: 1798400002000 }),
          JSON.stringify({
            type: "message",
            timestamp: 1798400002100,
            message: {
              role: "assistant",
              timestamp: 1798400002100,
              provider: "google",
              model: "gemini-pro",
              stopReason: "toolUse",
              durationMs: 800,
              usage: { input: 500, cacheRead: 500, output: 200, totalTokens: 1200, cost: { total: 0.01 } },
              content: [
                { type: "toolCall", id: "tc_2", name: "eda_pcb_dfm_check", arguments: { material: "FR4" } },
              ],
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: 1798400002500,
            message: {
              role: "toolResult",
              timestamp: 1798400002500,
              toolCallId: "tc_2",
              toolName: "eda_pcb_dfm_check",
              isError: false,
              content: [{ type: "text", text: JSON.stringify({ ok: true, verdict: "pass", blocker_count: 0 }) }],
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const { sqlite, db } = makeTestDb();
      try {
        db.insert(schema.sessions)
          .values([
            {
              id: "sess-parent",
              name: "PCB编排-SmartClock",
              cwd: wsDir,
              parentSessionId: null,
              designDomain: "pcb",
              agentRole: "pcb_floorplan",
              provider: "anthropic",
              modelId: "claude-sonnet",
              piSessionId: "parent-uuid",
              piSessionFile: parentFile,
              createdAt: 1798400000000,
              updatedAt: 1798400001900,
            },
            {
              id: "sess-child-rev",
              name: "[PCB终审] SmartClock",
              cwd: wsDir,
              parentSessionId: "sess-parent",
              designDomain: "pcb",
              agentRole: "pcb_review",
              provider: "google",
              modelId: "gemini-pro",
              piSessionId: "child-uuid",
              piSessionFile: childFile,
              createdAt: 1798400002000,
              updatedAt: 1798400002600,
            },
          ])
          .run();

        // 1. Export child with scope=tree -> automatically walks UP to root & collects full tree (2 sessions!)
        const bundle = buildSessionAuditBundle({
          db,
          piHomeDir: piHome,
          sessionId: "sess-child-rev",
          scope: "tree",
          format: "zip",
        });

        expect(bundle.manifest.scope).toBe("session_tree");
        expect(bundle.manifest.sessions_count).toBe(2);
        expect(bundle.manifest.ledger_verification.present).toBe(true);
        expect(bundle.manifest.ledger_verification.valid).toBe(true);
        expect(bundle.manifest.ledger_verification.entry_count).toBe(2);
        expect(bundle.manifest.verdicts.pcb_dfm).toBe("pass");
        expect(bundle.manifest.summary.circuitBreakerCount).toBe(1);
        expect(bundle.replayPlan.source).toBe("daemon_ledger");
        expect(bundle.replayPlan.steps).toHaveLength(2);

        // Unzip & verify every SHA-256 checksum in manifest.json AND SHA256SUMS.txt
        const entries = parseZip(bundle.body);
        const entryMap = new Map(entries.map((e) => [e.path, e.data]));
        expect(entryMap.has("manifest.json")).toBe(true);
        expect(entryMap.has("SHA256SUMS.txt")).toBe(true);
        expect(entryMap.has("audit-report.html")).toBe(true);
        expect(entryMap.has("summary.md")).toBe(true);
        expect(entryMap.has("timeline.jsonl")).toBe(true);
        expect(entryMap.has("operations/ops-ledger.jsonl")).toBe(true);
        expect(entryMap.has("operations/replay-plan.json")).toBe(true);
        expect(entryMap.has("repro/repro-case.json")).toBe(true);
        expect(entryMap.has("workspace/.eda-agent/plan.yaml")).toBe(true);
        expect(entryMap.has("workspace/.eda-agent/datasheets/STM32.pdf")).toBe(false); // excluded by default

        const manifestParsed = JSON.parse(entryMap.get("manifest.json")!.toString("utf8"));
        for (const f of manifestParsed.files) {
          const data = entryMap.get(f.path);
          expect(data).toBeDefined();
          expect(data!.length).toBe(f.bytes);
          expect(sha256Hex(data!)).toBe(f.sha256);
        }

        const sums = entryMap
          .get("SHA256SUMS.txt")!
          .toString("utf8")
          .trim()
          .split("\n");
        expect(sums.length).toBe(manifestParsed.files.length + 1);
        for (const line of sums) {
          const [hash, relPath] = line.split("  ");
          expect(sha256Hex(entryMap.get(relPath!)!)).toBe(hash);
        }

        // Verify secrets redacted in transcripts and HTML
        const parentExported = [...entryMap.entries()].find(([p]) => p.startsWith("sessions/01-"))![1].toString("utf8");
        expect(parentExported).not.toContain("secret_tok_999");
        expect(parentExported).not.toContain("abcdef1234567890SECRETTOKEN");
        expect(parentExported).toContain("[REDACTED]");
        expect(parentExported).toContain('"type":"image_ref"');

        // Verify extracted PNG exists in media/
        const mediaFiles = [...entryMap.keys()].filter((p) => p.startsWith("media/"));
        expect(mediaFiles.length).toBeGreaterThanOrEqual(2); // 1 from Pi JSONL + 1 from renders/board-top.png

        // Verify XSS payload escaped inside audit-report.html <script> tag
        const htmlText = entryMap.get("audit-report.html")!.toString("utf8");
        expect(htmlText).not.toContain("</script><img onerror=alert(1)>");
        expect(htmlText).toContain("\\u003c/script\\u003e");

        // 2. Single-session scope exports strictly 1 session
        const single = buildSessionAuditBundle({
          db,
          piHomeDir: piHome,
          sessionId: "sess-child-rev",
          scope: "single",
          format: "json",
        });
        expect(single.manifest.sessions_count).toBe(1);

        // 3. Project-wide bundle with includeDatasheets=true includes STM32.pdf
        const proj = buildProjectAuditBundle({
          db,
          piHomeDir: piHome,
          projectKey: wsDir.replace(/\\/g, "/").toLowerCase(),
          format: "zip",
          includeDatasheets: true,
        });
        const projEntries = new Map(parseZip(proj.body).map((e) => [e.path, e.data]));
        expect(projEntries.has("workspace/.eda-agent/datasheets/STM32.pdf")).toBe(true);

        // 4. Legacy pre-ledger fallback (remove ops-ledger.jsonl -> replay-plan.json still synthesized from Pi tool calls!)
        fs.unlinkSync(path.join(wsDir, ".eda-agent", "history", "ops-ledger.jsonl"));
        const legacy = buildSessionAuditBundle({
          db,
          piHomeDir: piHome,
          sessionId: "sess-parent",
          scope: "tree",
          format: "json",
        });
        expect(legacy.manifest.ledger_verification.present).toBe(false);
        expect(legacy.replayPlan.source).toBe("pi_transcript_fallback");
        expect(legacy.replayPlan.steps.length).toBeGreaterThanOrEqual(2);

        // 5. URL helper contract
        expect(sessionAuditExportUrl("s1", { format: "zip", scope: "tree" })).toBe(
          "/api/sessions/s1/audit-export?format=zip&scope=tree",
        );
        expect(projectAuditExportUrl({ project: "p1", domain: "pcb", format: "html" })).toBe(
          "/api/settings/project-audit/export?project=p1&domain=pcb&format=html",
        );
      } finally {
        sqlite.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
