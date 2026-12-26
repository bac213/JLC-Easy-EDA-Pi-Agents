/**
 * Library 5: Executable Tool RAG Store (`tool-library.db`, SQLite + FTS5).
 *
 * Minimal, zero-bloat Level 3 design:
 * - 2-state lifecycle: `ephemeral` (sandbox trial) -> `verified` (validated & persisted) + `disabled` switch.
 * - 3-level progressive loading (zero context pollution):
 *   - L1 (`searchL1`): compact index only (`tool_id`, `kind`, `category`, `title`, `summary`, `tags`, stats).
 *   - L2 (`getSpecL2`): parameter JSON schema, return contract, preconditions, examples, notes (no source code).
 *   - L3 (`getRuntimeL3`): builtin dispatcher key or sandbox JS source + content hash (loaded only by runtime).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from './sqliteCompat.js';
import { buildCjkBigrams } from './partsMemoryStore.js';
import { resolveMemoryDir } from './toolsConfig.js';

export type PcbToolKind = 'block' | 'patch' | 'analyze' | 'cli_script';
export type PcbToolCategory =
  | 'block_synth'
  | 'block_pack'
  | 'routing'
  | 'tuning'
  | 'pour'
  | 'silkscreen'
  | 'analysis'
  | 'cli'
  | 'custom';
export type PcbToolSource = 'builtin' | 'script';
export type PcbToolStatus = 'ephemeral' | 'verified';

export interface PcbToolL1Summary {
  tool_id: string;
  kind: PcbToolKind;
  category: PcbToolCategory;
  title: string;
  summary: string;
  tags: string[];
  source: PcbToolSource;
  status: PcbToolStatus;
  disabled: boolean;
  use_count: number;
  success_count: number;
  fail_count: number;
  score?: number;
}

export interface PcbToolL2Spec extends PcbToolL1Summary {
  params_schema: Record<string, unknown>;
  returns_spec: string;
  preconditions: string[];
  examples: Array<{ title: string; params: Record<string, unknown> }>;
  notes: string;
  content_hash: string;
  script_source?: string;
}

export interface PcbToolL3Runtime extends PcbToolL2Spec {
  builtin_key: string | null;
  script_source: string | undefined;
  test_input: Record<string, unknown> | null;
  created_at: number;
  updated_at: number;
}

export interface BuiltinPcbToolDef {
  tool_id: string;
  kind: PcbToolKind;
  category: PcbToolCategory;
  title: string;
  summary: string;
  tags: string[];
  builtin_key: string;
  params_schema: Record<string, unknown>;
  returns_spec: string;
  preconditions?: string[];
  examples?: Array<{ title: string; params: Record<string, unknown> }>;
  notes?: string;
  /** Optional readable script source (e.g., canonical EasyEDA CLI script recipe exposed via L2 include_source=true). */
  script_source?: string;
}

export interface UpsertScriptToolInput {
  tool_id: string;
  kind: PcbToolKind;
  category?: PcbToolCategory;
  title: string;
  summary: string;
  tags?: string[];
  params_schema?: Record<string, unknown>;
  returns_spec?: string;
  preconditions?: string[];
  examples?: Array<{ title: string; params: Record<string, unknown> }>;
  notes?: string;
  script_source: string;
  status?: PcbToolStatus;
  test_input?: Record<string, unknown> | null;
}

export interface SearchPcbToolsInput {
  query?: string;
  kind?: PcbToolKind;
  category?: PcbToolCategory;
  tags?: string[];
  source?: PcbToolSource;
  include_disabled?: boolean;
  limit?: number;
}

const TOOL_ID_RE = /^[a-z][a-z0-9_.-]{1,79}$/;

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tags) {
    const clean = String(t ?? '').trim().toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.slice(0, 24);
}

function computeToolContentHash(payload: {
  source: PcbToolSource;
  builtin_key?: string | null;
  script_source?: string | null;
  params_schema?: Record<string, unknown>;
}): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        s: payload.source,
        b: payload.builtin_key ?? null,
        c: payload.script_source ?? null,
        p: payload.params_schema ?? {},
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

function buildFtsQuery(raw: string): string | null {
  const cleaned = raw
    .replace(/['"`*():^~\\/{}[\]|<>!?@#$%&=+,;.]/g, ' ')
    .trim();
  if (!cleaned) return null;
  const asciiTokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && /[a-z0-9]/i.test(t));
  const cjk = buildCjkBigrams(cleaned)
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const terms = [...new Set([...asciiTokens, ...cjk])].slice(0, 16);
  if (terms.length === 0) {
    const single = cleaned.replace(/\s+/g, '');
    return single ? `"${single}"` : null;
  }
  return terms.map((t) => `"${t}"`).join(' OR ');
}

interface RawToolRow {
  tool_id: string;
  kind: PcbToolKind;
  category: PcbToolCategory;
  title: string;
  summary: string;
  tags_json: string;
  source: PcbToolSource;
  status: PcbToolStatus;
  disabled: number;
  params_schema_json: string;
  returns_spec: string;
  preconditions_json: string;
  examples_json: string;
  notes: string;
  builtin_key: string | null;
  script_source: string | null;
  content_hash: string;
  test_input_json: string | null;
  use_count: number;
  success_count: number;
  fail_count: number;
  created_at: number;
  updated_at: number;
  rank?: number;
}

export class PcbToolLibraryStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath?: string) {
    const target = dbPath ?? path.join(resolveMemoryDir(), 'tool-library.db');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.dbPath = target;
    this.db = new DatabaseSync(target);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pcb_tools (
        tool_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0,
        params_schema_json TEXT NOT NULL,
        returns_spec TEXT NOT NULL,
        preconditions_json TEXT NOT NULL,
        examples_json TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        builtin_key TEXT,
        script_source TEXT,
        content_hash TEXT NOT NULL,
        test_input_json TEXT,
        use_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS pcb_tools_fts USING fts5(
        tool_id UNINDEXED,
        search_text,
        tokenize = 'unicode61'
      );
    `);
  }

  private syncFtsRow(row: {
    tool_id: string;
    kind: string;
    category: string;
    title: string;
    summary: string;
    tags: string[];
    notes?: string;
  }): void {
    const plain = [
      row.tool_id.replace(/[._-]/g, ' '),
      row.tool_id,
      row.kind,
      row.category.replace(/_/g, ' '),
      row.title,
      row.summary,
      row.tags.join(' '),
      row.notes ?? '',
    ].join(' ');
    const searchText = `${plain} ${buildCjkBigrams(plain)}`.trim();
    this.db.prepare('DELETE FROM pcb_tools_fts WHERE tool_id = ?').run(row.tool_id);
    this.db
      .prepare('INSERT INTO pcb_tools_fts (tool_id, search_text) VALUES (?, ?)')
      .run(row.tool_id, searchText);
  }

  private rowToL1(row: RawToolRow): PcbToolL1Summary {
    return {
      tool_id: row.tool_id,
      kind: row.kind,
      category: row.category,
      title: row.title,
      summary: row.summary,
      tags: safeJsonParse<string[]>(row.tags_json, []),
      source: row.source,
      status: row.status,
      disabled: row.disabled === 1,
      use_count: row.use_count,
      success_count: row.success_count,
      fail_count: row.fail_count,
      ...(typeof row.rank === 'number' && Number.isFinite(row.rank)
        ? { score: Math.round(Math.max(0, -row.rank) * 1000) / 1000 }
        : {}),
    };
  }

  private rowToL2(row: RawToolRow, includeSource = false): PcbToolL2Spec {
    return {
      ...this.rowToL1(row),
      params_schema: safeJsonParse<Record<string, unknown>>(row.params_schema_json, {}),
      returns_spec: row.returns_spec,
      preconditions: safeJsonParse<string[]>(row.preconditions_json, []),
      examples: safeJsonParse<Array<{ title: string; params: Record<string, unknown> }>>(
        row.examples_json,
        [],
      ),
      notes: row.notes,
      content_hash: row.content_hash,
      ...(includeSource && row.script_source ? { script_source: row.script_source } : {}),
    };
  }

  /**
   * Idempotently register built-in Library 5 tools (preserves existing usage counters & disabled flags).
   */
  registerBuiltins(defs: readonly BuiltinPcbToolDef[]): number {
    const now = Date.now();
    const sel = this.db.prepare('SELECT use_count, success_count, fail_count, disabled, created_at FROM pcb_tools WHERE tool_id = ?');
    const upsert = this.db.prepare(`
      INSERT INTO pcb_tools (
        tool_id, kind, category, title, summary, tags_json, source, status, disabled,
        params_schema_json, returns_spec, preconditions_json, examples_json, notes,
        builtin_key, script_source, content_hash, test_input_json,
        use_count, success_count, fail_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'builtin', 'verified', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_id) DO UPDATE SET
        kind = excluded.kind,
        category = excluded.category,
        title = excluded.title,
        summary = excluded.summary,
        tags_json = excluded.tags_json,
        source = 'builtin',
        status = 'verified',
        params_schema_json = excluded.params_schema_json,
        returns_spec = excluded.returns_spec,
        preconditions_json = excluded.preconditions_json,
        examples_json = excluded.examples_json,
        notes = excluded.notes,
        builtin_key = excluded.builtin_key,
        script_source = excluded.script_source,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at
    `);

    let count = 0;
    this.db.exec('BEGIN');
    try {
      for (const def of defs) {
        if (!TOOL_ID_RE.test(def.tool_id)) {
          throw new Error(`Invalid builtin tool_id: ${def.tool_id}`);
        }
        const prev = sel.get(def.tool_id) as
          | { use_count: number; success_count: number; fail_count: number; disabled: number; created_at: number }
          | undefined;
        const tags = normalizeTags(def.tags);
        const scriptSource = typeof def.script_source === 'string' && def.script_source.trim()
          ? def.script_source.trim()
          : null;
        const hash = computeToolContentHash({
          source: 'builtin',
          builtin_key: def.builtin_key,
          script_source: scriptSource,
          params_schema: def.params_schema,
        });
        upsert.run(
          def.tool_id,
          def.kind,
          def.category,
          def.title,
          def.summary,
          JSON.stringify(tags),
          prev?.disabled ?? 0,
          JSON.stringify(def.params_schema ?? {}),
          def.returns_spec,
          JSON.stringify(def.preconditions ?? []),
          JSON.stringify(def.examples ?? []),
          def.notes ?? '',
          def.builtin_key,
          scriptSource,
          hash,
          prev?.use_count ?? 0,
          prev?.success_count ?? 0,
          prev?.fail_count ?? 0,
          prev?.created_at ?? now,
          now,
        );
        this.syncFtsRow({
          tool_id: def.tool_id,
          kind: def.kind,
          category: def.category,
          title: def.title,
          summary: def.summary,
          tags,
          notes: def.notes,
        });
        count++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return count;
  }

  /**
   * Persist a validated user/LLM script tool into Library 5.
   * Refuses to overwrite a built-in tool_id.
   */
  upsertScriptTool(
    input: UpsertScriptToolInput,
    opts: { allowOverwriteCliScript?: boolean } = {},
  ): PcbToolL2Spec {
    const toolId = String(input.tool_id ?? '').trim();
    if (!TOOL_ID_RE.test(toolId)) {
      throw new Error(
        `非法 tool_id "${toolId}"：须为小写字母开头、2-80 字符（仅允许 a-z 0-9 _ . -），如 script.led_ring_radial`,
      );
    }
    if (!input.summary?.trim() || !input.title?.trim()) {
      throw new Error('保存 PCB 脚本工具库工具必须提供 title 与 summary');
    }
    if (!input.script_source?.trim()) {
      throw new Error('保存脚本工具必须提供非空 script_source');
    }
    if (input.script_source.length > 64_000) {
      throw new Error('脚本源码超出 64 KB 上限');
    }

    if (
      input.kind !== 'block' &&
      input.kind !== 'patch' &&
      input.kind !== 'analyze' &&
      input.kind !== 'cli_script'
    ) {
      throw new Error(`非法工具 kind：${String(input.kind)}`);
    }
    const existing = this.db
      .prepare('SELECT source, kind, disabled, use_count, success_count, fail_count, created_at FROM pcb_tools WHERE tool_id = ?')
      .get(toolId) as
      | { source: string; kind: string; disabled: number; use_count: number; success_count: number; fail_count: number; created_at: number }
      | undefined;
    if (existing?.source === 'builtin') {
      throw new Error(`禁止覆盖内置工具：${toolId}，请换用 script.* 命名`);
    }
    if (existing?.kind === 'cli_script' && opts.allowOverwriteCliScript !== true) {
      throw new Error(`权限拒绝：当前角色禁止覆盖已有 cli_script 工具 ${toolId}`);
    }

    const now = Date.now();
    const category: PcbToolCategory = input.category ?? 'custom';
    const status: PcbToolStatus = input.status ?? 'verified';
    const tags = normalizeTags(input.tags);
    const paramsSchema = input.params_schema ?? { type: 'object', properties: {} };
    const returnsSpec =
      input.returns_spec?.trim() ||
      (input.kind === 'block'
        ? 'ModuleBlock (non-rectangular collisionRects[], ports[], partsRel[])'
        : input.kind === 'patch'
          ? 'PcbPatch (moveParts/addTracks/addVias/addPours/moveDesignators)'
          : 'Structured analysis JSON report');
    const hash = computeToolContentHash({
      source: 'script',
      script_source: input.script_source,
      params_schema: paramsSchema,
    });

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(`
          INSERT INTO pcb_tools (
            tool_id, kind, category, title, summary, tags_json, source, status, disabled,
            params_schema_json, returns_spec, preconditions_json, examples_json, notes,
            builtin_key, script_source, content_hash, test_input_json,
            use_count, success_count, fail_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'script', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(tool_id) DO UPDATE SET
            kind = excluded.kind,
            category = excluded.category,
            title = excluded.title,
            summary = excluded.summary,
            tags_json = excluded.tags_json,
            status = excluded.status,
            params_schema_json = excluded.params_schema_json,
            returns_spec = excluded.returns_spec,
            preconditions_json = excluded.preconditions_json,
            examples_json = excluded.examples_json,
            notes = excluded.notes,
            script_source = excluded.script_source,
            content_hash = excluded.content_hash,
            test_input_json = excluded.test_input_json,
            updated_at = excluded.updated_at
          WHERE pcb_tools.source != 'builtin'
        `)
        .run(
          toolId,
          input.kind,
          category,
          input.title.trim(),
          input.summary.trim(),
          JSON.stringify(tags),
          status,
          existing?.disabled ?? 0,
          JSON.stringify(paramsSchema),
          returnsSpec,
          JSON.stringify(input.preconditions ?? []),
          JSON.stringify(input.examples ?? []),
          input.notes ?? '',
          input.script_source,
          hash,
          input.test_input ? JSON.stringify(input.test_input) : null,
          existing?.use_count ?? 0,
          existing?.success_count ?? 0,
          existing?.fail_count ?? 0,
          existing?.created_at ?? now,
          now,
        );

      this.syncFtsRow({
        tool_id: toolId,
        kind: input.kind,
        category,
        title: input.title.trim(),
        summary: input.summary.trim(),
        tags,
        notes: input.notes,
      });
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    return this.getSpecL2(toolId)!;
  }

  /**
   * Level-1 progressive index search: returns ultra-compact summaries only (zero schema/source bloat).
   */
  searchL1(input: SearchPcbToolsInput = {}): PcbToolL1Summary[] {
    const rawLimit = Number(input.limit);
    const limit = Math.max(1, Math.min(40, Math.round(Number.isFinite(rawLimit) ? rawLimit : 12)));
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (!input.include_disabled) {
      where.push('t.disabled = 0');
    }
    if (input.kind) {
      where.push('t.kind = ?');
      params.push(input.kind);
    }
    if (input.category) {
      where.push('t.category = ?');
      params.push(input.category);
    }
    if (input.source) {
      where.push('t.source = ?');
      params.push(input.source);
    }

    const reqTags = normalizeTags(input.tags);
    for (const tg of reqTags) {
      where.push('EXISTS (SELECT 1 FROM json_each(t.tags_json) WHERE json_each.value = ?)');
      params.push(tg);
    }

    const rawQuery = typeof input.query === 'string' ? input.query.trim() : '';
    const ftsQuery = rawQuery ? buildFtsQuery(rawQuery) : null;
    if (rawQuery && !ftsQuery) {
      // Punctuation-only query (e.g. "***") matches nothing instead of dumping all tools.
      return [];
    }

    let rows: RawToolRow[] = [];

    if (ftsQuery) {
      const sql = `
        SELECT t.*, bm25(pcb_tools_fts) AS rank
        FROM pcb_tools_fts f
        JOIN pcb_tools t ON t.tool_id = f.tool_id
        WHERE pcb_tools_fts MATCH ?
        ${where.length ? `AND ${where.join(' AND ')}` : ''}
        ORDER BY rank ASC, t.use_count DESC, t.updated_at DESC
        LIMIT ?
      `;
      try {
        rows = this.db.prepare(sql).all(ftsQuery, ...params, limit) as unknown as RawToolRow[];
      } catch {
        rows = [];
      }
      if (rows.length === 0) {
        const escaped = rawQuery.toLowerCase().replace(/[\\%_]/g, '\\$&');
        const needle = `%${escaped}%`;
        const fallbackSql = `
          SELECT t.*
          FROM pcb_tools t
          WHERE (
            LOWER(t.tool_id) LIKE ? ESCAPE '\\' OR
            LOWER(t.title) LIKE ? ESCAPE '\\' OR
            LOWER(t.summary) LIKE ? ESCAPE '\\' OR
            LOWER(t.tags_json) LIKE ? ESCAPE '\\'
          )
          ${where.length ? `AND ${where.join(' AND ')}` : ''}
          ORDER BY t.use_count DESC, t.updated_at DESC
          LIMIT ?
        `;
        rows = this.db
          .prepare(fallbackSql)
          .all(needle, needle, needle, needle, ...params, limit) as unknown as RawToolRow[];
      }
    } else {
      const sql = `
        SELECT t.*
        FROM pcb_tools t
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY (CASE WHEN t.source = 'builtin' THEN 0 ELSE 1 END), t.use_count DESC, t.tool_id ASC
        LIMIT ?
      `;
      rows = this.db.prepare(sql).all(...params, limit) as unknown as RawToolRow[];
    }

    return rows.slice(0, limit).map((r) => this.rowToL1(r));
  }

  /**
   * Level-2 progressive contract fetch: loads parameter schema, preconditions, examples.
   * Omits script source by default so normal tool invocation never floods LLM context.
   */
  getSpecL2(toolId: string, opts: { includeSource?: boolean } = {}): PcbToolL2Spec | null {
    const row = this.db
      .prepare('SELECT * FROM pcb_tools WHERE tool_id = ?')
      .get(toolId.trim()) as RawToolRow | undefined;
    if (!row) return null;
    return this.rowToL2(row, opts.includeSource === true);
  }

  /**
   * Level-3 runtime loader (daemon internal only).
   */
  getRuntimeL3(toolId: string): PcbToolL3Runtime | null {
    const row = this.db
      .prepare('SELECT * FROM pcb_tools WHERE tool_id = ?')
      .get(toolId.trim()) as RawToolRow | undefined;
    if (!row) return null;
    return {
      ...this.rowToL2(row, true),
      builtin_key: row.builtin_key,
      script_source: row.script_source ?? undefined,
      test_input: safeJsonParse<Record<string, unknown> | null>(row.test_input_json, null),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  recordUsage(toolId: string, succeeded: boolean): void {
    this.db
      .prepare(`
        UPDATE pcb_tools
        SET use_count = use_count + 1,
            success_count = success_count + ?,
            fail_count = fail_count + ?,
            updated_at = ?
        WHERE tool_id = ?
      `)
      .run(succeeded ? 1 : 0, succeeded ? 0 : 1, Date.now(), toolId.trim());
  }

  setDisabled(toolId: string, disabled: boolean): boolean {
    const info = this.db
      .prepare('UPDATE pcb_tools SET disabled = ?, updated_at = ? WHERE tool_id = ?')
      .run(disabled ? 1 : 0, Date.now(), toolId.trim());
    return Number(info.changes ?? 0) > 0;
  }

  getStats(): { total: number; builtins: number; scripts: number; verified: number; disabled: number } {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN source = 'builtin' THEN 1 ELSE 0 END) AS builtins,
          SUM(CASE WHEN source = 'script' THEN 1 ELSE 0 END) AS scripts,
          SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) AS verified,
          SUM(CASE WHEN disabled = 1 THEN 1 ELSE 0 END) AS disabled
        FROM pcb_tools
      `)
      .get() as Record<string, number | null>;
    return {
      total: Number(row?.total ?? 0),
      builtins: Number(row?.builtins ?? 0),
      scripts: Number(row?.scripts ?? 0),
      verified: Number(row?.verified ?? 0),
      disabled: Number(row?.disabled ?? 0),
    };
  }

  close(): void {
    this.db.close();
  }
}

let sharedStore: PcbToolLibraryStore | null = null;

export function getPcbToolLibraryStore(dbPath?: string): PcbToolLibraryStore {
  if (dbPath) return new PcbToolLibraryStore(dbPath);
  if (!sharedStore) {
    sharedStore = new PcbToolLibraryStore();
  }
  return sharedStore;
}
