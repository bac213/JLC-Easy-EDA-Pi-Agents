import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import {
  classifyAttachmentKind,
  composeMessageWithAttachments,
  parseAttachedFilesFromMessage,
  type UploadedAttachment,
} from "@/lib/attachments";
import {
  countPdfPagesFallback,
  sanitizeUploadFilename,
  saveAndAnalyzeSessionAttachment,
} from "@/lib/attachments-server";
import { Composer } from "@/components/Composer";
import { MessageItem } from "@/components/MessageItem";
import type { AgentMessage } from "@/lib/control/types";

describe("attachment prompt serialization & user-bubble chip parsing", () => {
  test("classifies PDFs, Office docs, BOM/text, EDA & archives accurately", () => {
    expect(classifyAttachmentKind("STM32G030_DS.pdf", "application/pdf")).toBe("pdf");
    expect(classifyAttachmentKind("BOM_v2.xlsx")).toBe("office");
    expect(classifyAttachmentKind("requirements.docx")).toBe("office");
    expect(classifyAttachmentKind("bom.csv")).toBe("text");
    expect(classifyAttachmentKind("clock.eprj3")).toBe("eda");
    expect(classifyAttachmentKind("gerber.zip")).toBe("archive");
  });

  test("round-trips composeMessageWithAttachments -> parseAttachedFilesFromMessage cleanly", () => {
    const pdfAtt: UploadedAttachment = {
      id: "att_1",
      name: "RT9078_datasheet.pdf",
      relPath: ".eda-agent/uploads/RT9078_datasheet.pdf",
      absPath: "E:/proj/.eda-agent/uploads/RT9078_datasheet.pdf",
      mimeType: "application/pdf",
      size: 1_245_000,
      kind: "pdf",
      pageCount: 18,
      outline: ["p.1 Features", "p.3 Pin Configuration", "p.7 Typical Application"],
      extractedMdRelPath: ".eda-agent/uploads/RT9078_datasheet.pdf.extracted.md",
      extractedMdAbsPath: "E:/proj/.eda-agent/uploads/RT9078_datasheet.pdf.extracted.md",
      inlineExcerpt: "# RT9078 Ultra-Low Quiescent Current LDO\nInput 2.2V-5.5V, Output 300mA",
      truncated: true,
    };

    const composed = composeMessageWithAttachments("请按这份 LDO 手册设计 3.0V 电源模块", [pdfAtt]);
    expect(composed).toContain("<attached_files>");
    expect(composed).toContain(".eda-agent/uploads/RT9078_datasheet.pdf.extracted.md");
    expect(composed).toContain("Pin Configuration");
    expect(composed).toContain("RT9078 Ultra-Low Quiescent Current LDO");

    const parsed = parseAttachedFilesFromMessage(composed);
    expect(parsed.bodyText).toBe("请按这份 LDO 手册设计 3.0V 电源模块");
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]!.name).toBe("RT9078_datasheet.pdf");
    expect(parsed.attachments[0]!.pageCount).toBe(18);
    expect(parsed.attachments[0]!.relPath).toBe(".eda-agent/uploads/RT9078_datasheet.pdf");

    // Empty prompt with file-only send generates sensible default instruction
    const fileOnly = composeMessageWithAttachments("", [pdfAtt]);
    expect(fileOnly).toContain("请查阅我附加的文件");
    expect(parseAttachedFilesFromMessage(fileOnly).attachments).toHaveLength(1);
  });

  test("MessageItem renders clickable attachment chips and hides raw <attached_files> XML", () => {
    const pdfAtt: UploadedAttachment = {
      id: "att_2",
      name: "spec.pdf",
      relPath: ".eda-agent/uploads/spec.pdf",
      absPath: "/ws/.eda-agent/uploads/spec.pdf",
      mimeType: "application/pdf",
      size: 204800,
      kind: "pdf",
      pageCount: 6,
      likelyScanned: true,
    };
    const msg = {
      role: "user",
      timestamp: Date.now(),
      content: composeMessageWithAttachments("看看规格书", [pdfAtt]),
    } as unknown as AgentMessage;

    const html = renderToString(
      createElement(MessageItem, {
        message: msg,
        sessionId: "sess-pdf-1",
        toolResults: new Map(),
        toolLive: {},
      }),
    );
    expect(html).toContain("看看规格书");
    expect(html).toContain("spec.pdf");
    expect(html).toContain("6p");
    expect(html).toContain("扫描件");
    expect(html).toContain("/api/sessions/sess-pdf-1/files/raw?path=.eda-agent%2Fuploads%2Fspec.pdf");
    expect(html).not.toContain("&lt;attached_files&gt;");
    expect(html).not.toContain("attachments_meta");
  });

  test("Composer accepts PDF and engineering files via file input", () => {
    const html = renderToString(
      createElement(Composer, {
        streaming: false,
        compacting: false,
        queueCounts: { steering: 0, followUp: 0 },
        sessionId: "sess-1",
        onSend: () => {},
        onAbort: () => {},
      }),
    );
    expect(html).toContain(".pdf");
    expect(html).toContain("image/*");
    expect(html).toContain(".xlsx");
    expect(html).toContain(".csv");
  });
});

describe("server attachment persistence & native PDF extraction", () => {
  test("jails hostile filenames inside .eda-agent/uploads and saves text + dedup cleanly", async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-upload-test-"));
    try {
      expect(sanitizeUploadFilename("../../etc/passwd.pdf")).toBe("passwd.pdf");
      expect(sanitizeUploadFilename("C:\\Users\\a\\my spec:1?.pdf")).toBe("my_spec_1_.pdf");

      const csvBytes = Buffer.from("Ref,Value,Package\nR1,10k,0603\nC1,100nF,0603\n", "utf8");
      const first = await saveAndAnalyzeSessionAttachment(tmpWs, {
        name: "../../BOM.csv",
        mimeType: "text/csv",
        bytes: csvBytes,
      });
      expect(first.relPath).toBe(".eda-agent/uploads/BOM.csv");
      expect(first.kind).toBe("text");
      expect(first.lineCount).toBe(4);
      expect(first.inlineExcerpt).toContain("R1,10k,0603");
      expect(fs.existsSync(path.join(tmpWs, ".eda-agent", "uploads", "BOM.csv"))).toBe(true);

      // Identical content reuses path cleanly
      const same = await saveAndAnalyzeSessionAttachment(tmpWs, {
        name: "BOM.csv",
        mimeType: "text/csv",
        bytes: csvBytes,
      });
      expect(same.relPath).toBe(".eda-agent/uploads/BOM.csv");

      // Different content with same filename gets collision-safe suffix
      const diff = await saveAndAnalyzeSessionAttachment(tmpWs, {
        name: "BOM.csv",
        mimeType: "text/csv",
        bytes: Buffer.from("Ref,Value\nR2,4.7k\n", "utf8"),
      });
      expect(diff.relPath).not.toBe(".eda-agent/uploads/BOM.csv");
      expect(diff.relPath.startsWith(".eda-agent/uploads/BOM_")).toBe(true);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test("extracts real PDF page count and .extracted.md sidecar via bundled native anymd", async () => {
    // Locate any existing real PDF datasheet in repo workspaces, else synthesize a valid minimal PDF
    const wsRoot = path.resolve(process.cwd(), "..", "..", "release", "agent", "workspaces");
    let samplePdfPath: string | null = null;
    if (fs.existsSync(wsRoot)) {
      for (const dir of fs.readdirSync(wsRoot)) {
        const dsDir = path.join(wsRoot, dir, ".eda-agent", "datasheets");
        if (!fs.existsSync(dsDir)) continue;
        const pdf = fs.readdirSync(dsDir).find((f) => f.toLowerCase().endsWith(".pdf"));
        if (pdf) {
          samplePdfPath = path.join(dsDir, pdf);
          break;
        }
      }
    }

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-pdf-upload-"));
    try {
      const pdfBytes = samplePdfPath
        ? fs.readFileSync(samplePdfPath)
        : Buffer.from(
            "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>endobj\n%%EOF\n",
            "latin1",
          );
      const att = await saveAndAnalyzeSessionAttachment(tmpWs, {
        name: samplePdfPath ? path.basename(samplePdfPath) : "minimal.pdf",
        mimeType: "application/pdf",
        bytes: pdfBytes,
      });

      expect(att.kind).toBe("pdf");
      expect(att.pageCount).toBeGreaterThanOrEqual(1);
      expect(countPdfPagesFallback(pdfBytes)).toBeGreaterThanOrEqual(1);
      if (samplePdfPath) {
        // Real datasheet PDF should produce a readable Markdown companion via bundled anymd
        expect(att.extractedMdRelPath).toBeDefined();
        expect(fs.existsSync(path.join(tmpWs, att.extractedMdRelPath!))).toBe(true);
        expect((att.inlineExcerpt ?? "").length).toBeGreaterThan(50);
      }
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  }, 20000);
});
