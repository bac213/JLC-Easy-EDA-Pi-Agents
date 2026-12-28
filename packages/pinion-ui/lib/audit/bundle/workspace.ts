import fs from "node:fs";
import path from "node:path";
import type { ZipInputEntry } from "../zip";
import { sha256Hex } from "./crypto";
import type { ExtractedMediaItem } from "./types";

// ============================================================================
// 6. Workspace Engineering Artifact Collector
// ============================================================================

const WORKSPACE_ARTIFACT_LIMIT_BYTES = 25 * 1024 * 1024;
const WORKSPACE_MEDIA_LIMIT_BYTES = 35 * 1024 * 1024;
const WORKSPACE_DATASHEET_LIMIT_BYTES = 50 * 1024 * 1024;

export function collectWorkspaceFiles(opts: {
  cwd: string;
  includeArtifacts: boolean;
  includeMedia: boolean;
  includeDatasheets: boolean;
  mediaMap: Map<string, ExtractedMediaItem>;
}): ZipInputEntry[] {
  if (!opts.cwd || opts.cwd === "(unknown)" || !fs.existsSync(/*turbopackIgnore: true*/ opts.cwd)) {
    return [];
  }
  const out: ZipInputEntry[] = [];
  let textBytes = 0;
  let mediaBytes = 0;
  let pdfBytes = 0;

  const addFileIfSafe = (absPath: string, zipRelPath: string, kind: "text" | "media" | "pdf") => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ absPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size === 0) return;

    if (kind === "text") {
      if (stat.size > 4 * 1024 * 1024 || textBytes + stat.size > WORKSPACE_ARTIFACT_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        textBytes += buf.length;
        out.push({ path: zipRelPath, data: buf, mtime: stat.mtimeMs });
      } catch {
        // skip unreadable
      }
      return;
    }

    if (kind === "media") {
      if (!opts.includeMedia) return;
      if (stat.size > 8 * 1024 * 1024 || mediaBytes + stat.size > WORKSPACE_MEDIA_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        mediaBytes += buf.length;
        const hash = sha256Hex(buf);
        const ext = path.extname(absPath).slice(1).toLowerCase() || "png";
        if (!opts.mediaMap.has(zipRelPath)) {
          opts.mediaMap.set(zipRelPath, {
            path: zipRelPath,
            label: path.basename(absPath),
            mimeType: ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`,
            bytes: buf.length,
            sha256: hash,
            data: buf,
          });
        }
      } catch {
        // skip
      }
      return;
    }

    if (kind === "pdf") {
      if (!opts.includeDatasheets) return;
      if (stat.size > 15 * 1024 * 1024 || pdfBytes + stat.size > WORKSPACE_DATASHEET_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        pdfBytes += buf.length;
        out.push({ path: zipRelPath, data: buf, mtime: stat.mtimeMs, store: true });
      } catch {
        // skip
      }
    }
  };

  if (opts.includeArtifacts) {
    addFileIfSafe(path.join(/*turbopackIgnore: true*/ opts.cwd, ".eda-project.json"), "workspace/.eda-project.json", "text");
  }

  const edaDir = path.join(/*turbopackIgnore: true*/ opts.cwd, ".eda-agent");
  if (!fs.existsSync(/*turbopackIgnore: true*/ edaDir)) return out;

  if (opts.includeArtifacts) {
    const topFiles = [
      "plan.yaml",
      "plan.md",
      "audit-report.md",
      "pcb-brief.yaml",
      "pcb-brief.md",
      "pcb-constraints.yaml",
    ];
    for (const f of topFiles) {
      addFileIfSafe(path.join(/*turbopackIgnore: true*/ edaDir, f), `workspace/.eda-agent/${f}`, "text");
    }

    const walkSubdir = (subRel: string, maxFiles: number, allowExtRe: RegExp) => {
      const root = path.join(/*turbopackIgnore: true*/ edaDir, subRel);
      if (!fs.existsSync(/*turbopackIgnore: true*/ root)) return;
      let count = 0;
      const walk = (dir: string, relPrefix: string) => {
        if (count >= maxFiles) return;
        let ents: fs.Dirent[];
        try {
          ents = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          if (count >= maxFiles) break;
          const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walk(full, rel);
          } else if (ent.isFile() && allowExtRe.test(ent.name)) {
            count += 1;
            addFileIfSafe(full, `workspace/.eda-agent/${subRel}/${rel}`, "text");
          }
        }
      };
      walk(root, "");
    };

    walkSubdir("modules", 120, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("evidence", 80, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("audits", 60, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("pcb-staged", 60, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("pcb-blocks", 80, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("offload", 40, /\.(?:ya?ml|md|json|txt)$/i);
  }

  if (opts.includeMedia) {
    const mediaSubdirs = ["renders", "sch-sandbox", "custom-lib/inspect", "pcb-blocks", "pcb-staged"];
    let mediaFiles = 0;
    for (const sub of mediaSubdirs) {
      const root = path.join(/*turbopackIgnore: true*/ edaDir, sub);
      if (!fs.existsSync(/*turbopackIgnore: true*/ root)) continue;
      const walkMedia = (dir: string, relPrefix: string) => {
        if (mediaFiles >= 80) return;
        let ents: fs.Dirent[];
        try {
          ents = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          if (mediaFiles >= 80) break;
          const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walkMedia(full, rel);
          } else if (ent.isFile() && /\.(?:png|jpe?g|webp)$/i.test(ent.name)) {
            mediaFiles += 1;
            addFileIfSafe(full, `media/workspace/${sub}/${rel}`, "media");
          }
        }
      };
      walkMedia(root, "");
    }
  }

  if (opts.includeDatasheets) {
    const dsDir = path.join(/*turbopackIgnore: true*/ edaDir, "datasheets");
    if (fs.existsSync(/*turbopackIgnore: true*/ dsDir)) {
      try {
        for (const ent of fs.readdirSync(/*turbopackIgnore: true*/ dsDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name.toLowerCase().endsWith(".pdf")) {
            addFileIfSafe(
              path.join(/*turbopackIgnore: true*/ dsDir, ent.name),
              `workspace/.eda-agent/datasheets/${ent.name}`,
              "pdf",
            );
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return out;
}
