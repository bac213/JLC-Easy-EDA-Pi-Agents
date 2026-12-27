/**
 * 库 4：统一经验与规范库（lessons/*.md 人类可读源文件 + SQLite 统计/FTS + 内存编译硬锚点匹配器）。
 *
 * 承载两类卡片：
 * - kind: "guideline" — 工程规范/契约/布线准则/审图边界（由原静态 SKILL 迁移，支持 pinned 豁免 stale 衰减，按需检索 + 派发动态召回）；
 * - kind: "pitfall"   — 跨器件/跨模块通用避坑经验（硬锚点实时拦截 + 语义召回）。
 *
 * 设计原则：
 * 1. 绝不要求硬件工程师维护私有 SQL：经验与规范源文件是极简 YAML Frontmatter + Markdown 卡片，人类可读可改，Agent 可按需查阅与沉淀。
 * 2. 瘦身定位：单料坑挂库 1（parts_memory / lcsc_datasheet_facts），单模块坑挂库 3（key_tradeoffs），
 *    本库收纳跨器件通用禁忌（pitfall）与可演化工程规范（guideline）。
 * 3. 四条安全栓：
 *    - 只有 verified / board_proven 允许当 blocker，candidate 强制降为 caution；
 *    - net_patterns 必须词边界匹配，防止 CC* 误杀 VCC；
 *    - validateCircuitDesign 允许 circuit.yaml 显式写 waiver 豁免防卡死；
 *    - 按 injected_count / adopted_count 追踪长期低采纳噪音 pitfall 卡并自动标 stale 停用（guideline / pinned 卡豁免自动衰减）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './sqliteCompat.js';
import { buildCjkBigrams, normalizeLcscId } from './partsMemoryStore.js';
import { resolveMemoryDir, resolvePiHomeDir } from './toolsConfig.js';

export type LessonStage = 'orchestrator' | 'selection' | 'library' | 'script' | 'validate' | 'audit' | 'pcb';
export type LessonKind = 'pitfall' | 'guideline';
export type LessonSeverity = 'caution' | 'blocker';
export type LessonTrustLevel = 'candidate' | 'verified' | 'board_proven';

export const VALID_LESSON_STAGES: ReadonlySet<LessonStage> = new Set<LessonStage>([
  'orchestrator',
  'selection',
  'library',
  'script',
  'validate',
  'audit',
  'pcb',
]);

export function isValidLessonStage(value: unknown): value is LessonStage {
  return typeof value === 'string' && VALID_LESSON_STAGES.has(value as LessonStage);
}

export interface DesignLessonRecord {
  lesson_id: string;
  kind: LessonKind;
  title: string;
  stages: LessonStage[];
  severity: LessonSeverity;
  pinned: boolean;
  tags: string[];
  lcsc_ids: string[];
  mpn_patterns: string[];
  catalog_codes: string[];
  net_patterns: string[];
  scenario: string;
  pitfall: string;
  remedy: string;
  body: string;
  trust_level: LessonTrustLevel;
  stale: boolean;
  injected_count: number;
  adopted_count: number;
  content_hash: string;
  file_path: string;
  updated_at: number;
}

export interface RecordLessonInput {
  lesson_id?: string;
  kind?: LessonKind;
  title: string;
  stages?: LessonStage[];
  severity?: LessonSeverity;
  pinned?: boolean;
  tags?: string[];
  lcsc_ids?: string[];
  mpn_patterns?: string[];
  catalog_codes?: string[];
  net_patterns?: string[];
  scenario?: string;
  pitfall?: string;
  remedy?: string;
  body?: string;
  trust_level?: LessonTrustLevel;
}

export interface SearchLessonsOptions {
  limit?: number;
  stage?: LessonStage;
  /** Optional multi-stage filter (OR semantics); preserves full compatibility with `stage`. */
  stages?: LessonStage[];
  kind?: LessonKind;
}

export interface CircuitDesignMatchInput {
  components: Array<{ ref?: string; part?: string; lcsc?: string; catalog_code?: string }>;
  nets: Record<string, string[]>;
  /** circuit.yaml 中显式豁免的 lesson_id -> 理由 */
  waivers?: Record<string, string>;
}

export interface LessonMatchHit {
  lesson_id: string;
  title: string;
  severity: LessonSeverity;
  effective_severity: LessonSeverity;
  waived: boolean;
  waiver_reason?: string;
  matched_by: string;
  pitfall: string;
  remedy: string;
}

interface CompiledLessonRule {
  lesson: DesignLessonRecord;
  lcscSet: Set<string>;
  catalogSet: Set<string>;
  mpnRegexes: RegExp[];
  netRegexes: RegExp[];
}

const LESSON_SCHEMA = `
CREATE TABLE IF NOT EXISTS design_lessons (
  lesson_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'pitfall',
  title TEXT NOT NULL,
  stages TEXT NOT NULL DEFAULT '["selection","validate","audit"]',
  severity TEXT NOT NULL DEFAULT 'caution',
  pinned INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  lcsc_ids TEXT NOT NULL DEFAULT '[]',
  mpn_patterns TEXT NOT NULL DEFAULT '[]',
  catalog_codes TEXT NOT NULL DEFAULT '[]',
  net_patterns TEXT NOT NULL DEFAULT '[]',
  scenario TEXT NOT NULL DEFAULT '',
  pitfall TEXT NOT NULL DEFAULT '',
  remedy TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  stale INTEGER NOT NULL DEFAULT 0,
  injected_count INTEGER NOT NULL DEFAULT 0,
  adopted_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  file_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS design_lessons_fts USING fts5(
  lesson_id UNINDEXED,
  search_text,
  tokenize='unicode61'
);
`;

const BUILTIN_SEED_LESSONS: RecordLessonInput[] = [
  {
    lesson_id: 'usbc-cc-rail-to-rail-esd',
    kind: 'pitfall',
    title: 'USB-C CC1/CC2 避免直连 VBUS 上拉型 5V ESD 阵列（如 SRV05-4）',
    stages: ['selection', 'validate', 'audit'],
    severity: 'caution',
    tags: ['USB-C', 'CC1', 'CC2', 'ESD', 'TVS', 'SRV05-4'],
    mpn_patterns: ['SRV05-4*', 'USBLC6-4*'],
    net_patterns: ['CC1', 'CC2', 'USB_CC1', 'USB_CC2', 'TYPEC_CC1', 'TYPEC_CC2'],
    scenario: 'USB Type-C 接口 CC1/CC2 配置通道静电与浪涌保护（尤其兼容 3A/PD 充电头）',
    pitfall:
      'SRV05-4 等 Pin5=VBUS 的 rail-to-rail 阵列在冷插拔 VBUS=0V 时，上导引管会将 CC 钳位在 ~0.6V 导致 3A/PD 充电头误判为 Ra 而拒发 5V；PD 9V~20V 或邻脚短路会直接击穿 5V 阵列。',
    remedy:
      'CC1/CC2 优先用独立对地单向/双向 TVS（无向上至 VBUS 导引管；PD 场景选 Vrwm>=20V 或专用端口保护 IC）；USB 2.0 D+/D- 用 USBLC6-2SC6；纯 5V 方案若复用 SRV05-4 须悬空 Pin5 并另配 VBUS 保护。',
    trust_level: 'verified',
  },
];

function resolveDefaultSeedDirs(): string[] {
  const dirs: string[] = [];
  const piHomeLessons = path.join(resolvePiHomeDir(), 'lessons');
  dirs.push(piHomeLessons);
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // dist/tools -> packages/agent-daemon -> packages/agent-assets/lessons
    dirs.push(path.resolve(here, '..', '..', '..', 'agent-assets', 'lessons'));
  } catch {
    // ignore
  }
  return Array.from(new Set(dirs));
}

function normalizeStages(raw: unknown, kind: LessonKind): LessonStage[] {
  const arr = Array.isArray(raw) ? raw : [];
  const clean = arr
    .map((s) => String(s).trim().toLowerCase() as LessonStage)
    .filter((s) => VALID_LESSON_STAGES.has(s));
  if (clean.length > 0) return Array.from(new Set(clean));
  return kind === 'guideline' ? ['orchestrator', 'selection', 'script', 'audit'] : ['selection', 'validate', 'audit'];
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 词边界/整段通配符编译（绝不裸子串匹配，防止 CC* 误杀 VCC）。 */
function compileWildcardRegex(pattern: string, isNet: boolean): RegExp | null {
  const p = pattern.trim();
  if (!p) return null;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[A-Z0-9_-]*');
  if (isNet) {
    return new RegExp(`(?:^|[^A-Z0-9])${escaped}(?:$|[^A-Z0-9])`, 'i');
  }
  return new RegExp(`^${escaped}`, 'i');
}

function effectiveSeverityOf(lesson: DesignLessonRecord): LessonSeverity {
  // 安全栓 ①：candidate 永远不允许作为 blocker 拦截提交
  if (lesson.severity === 'blocker' && (lesson.trust_level === 'verified' || lesson.trust_level === 'board_proven')) {
    return 'blocker';
  }
  return 'caution';
}

function serializeLessonMarkdown(lesson: DesignLessonRecord): string {
  const fm = [
    '---',
    `lesson_id: ${lesson.lesson_id}`,
    `kind: ${lesson.kind}`,
    `title: ${JSON.stringify(lesson.title)}`,
    `stages: ${JSON.stringify(lesson.stages)}`,
    `severity: ${lesson.severity}`,
    `trust_level: ${lesson.trust_level}`,
    `pinned: ${lesson.pinned}`,
    `stale: ${lesson.stale}`,
    `tags: ${JSON.stringify(lesson.tags)}`,
    `lcsc_ids: ${JSON.stringify(lesson.lcsc_ids)}`,
    `mpn_patterns: ${JSON.stringify(lesson.mpn_patterns)}`,
    `catalog_codes: ${JSON.stringify(lesson.catalog_codes)}`,
    `net_patterns: ${JSON.stringify(lesson.net_patterns)}`,
    '---',
    '',
    `# ${lesson.title}`,
    '',
  ];
  if (lesson.kind === 'guideline') {
    if (lesson.scenario) {
      fm.push(`> 适用场景：${lesson.scenario}`, '');
    }
    const content = lesson.body || lesson.remedy || '';
    if (content) {
      fm.push(content, '');
    }
    return fm.join('\n');
  }
  fm.push(
    '## 适用场景',
    lesson.scenario,
    '',
    '## 坑点与根因',
    lesson.pitfall,
    '',
    '## 正确做法',
    lesson.remedy,
    '',
  );
  return fm.join('\n');
}

function parseLessonMarkdown(
  content: string,
  filePath: string,
): (Partial<RecordLessonInput> & { stale?: boolean }) | null {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(content);
  if (!fmMatch) return null;
  const meta: Record<string, string> = {};
  for (const line of fmMatch[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const parseField = <T>(key: string, fallback: T): T => {
    const raw = meta[key];
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  };
  const rawBody = fmMatch[2];
  const extractSection = (heading: string): string => {
    const re = new RegExp(`##\\s*${heading}\\s*\\r?\\n([\\s\\S]*?)(?=\\r?\\n##\\s|$)`, 'i');
    const m = re.exec(rawBody);
    return m ? m[1].trim() : '';
  };

  const lessonId = meta.lesson_id || path.basename(filePath, '.md');
  const kind: LessonKind = meta.kind === 'guideline' ? 'guideline' : 'pitfall';
  const title = parseField<string>('title', lessonId);
  const stages = normalizeStages(parseField<unknown>('stages', []), kind);

  let scenario = extractSection('适用场景');
  let pitfall = extractSection('坑点与根因');
  let remedy = extractSection('正确做法');
  let body = '';

  if (kind === 'guideline') {
    let stripped = rawBody.replace(/^\s*#\s+[^\r\n]+\r?\n?/, '').trim();
    const scenarioQuote = /^>\s*适用场景[：:]\s*([^\r\n]+)\r?\n?/.exec(stripped);
    if (scenarioQuote) {
      if (!scenario) scenario = scenarioQuote[1].trim();
      stripped = stripped.slice(scenarioQuote[0].length).trim();
    }
    body = stripped;
    if (!scenario && meta.scenario) {
      scenario = parseField<string>('scenario', '');
    }
    if (!pitfall) pitfall = '';
    if (!remedy) remedy = '';
  }

  return {
    lesson_id: lessonId,
    kind,
    title,
    stages,
    severity: (meta.severity === 'blocker' ? 'blocker' : 'caution') as LessonSeverity,
    pinned: meta.pinned === 'true',
    tags: parseField<string[]>('tags', []),
    trust_level:
      meta.trust_level === 'board_proven' || meta.trust_level === 'verified'
        ? (meta.trust_level as LessonTrustLevel)
        : 'candidate',
    stale: meta.stale === 'true',
    lcsc_ids: parseField<string[]>('lcsc_ids', []),
    mpn_patterns: parseField<string[]>('mpn_patterns', []),
    catalog_codes: parseField<string[]>('catalog_codes', []),
    net_patterns: parseField<string[]>('net_patterns', []),
    scenario,
    pitfall,
    remedy,
    body,
  };
}

function buildLessonFtsText(l: DesignLessonRecord): string {
  const base = [
    l.lesson_id,
    l.title,
    l.tags.join(' '),
    l.scenario,
    l.pitfall,
    l.remedy,
    l.body,
    l.lcsc_ids.join(' '),
    l.mpn_patterns.join(' '),
    l.net_patterns.join(' '),
  ]
    .filter(Boolean)
    .join(' ');
  const norm = base.replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ');
  return [base, norm, buildCjkBigrams(base)].filter(Boolean).join(' \n ');
}

function extractQueryUnits(query: string): string[] {
  const units = new Set<string>();
  const cleaned = query
    .trim()
    .replace(/[/\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  for (const token of cleaned.split(/\s+/).filter(Boolean)) {
    if (/[\u4e00-\u9fff]/.test(token)) {
      const cjkRuns = token.match(/[\u4e00-\u9fff]+/g) ?? [];
      for (const run of cjkRuns) {
        if (run.length <= 2) {
          units.add(run);
        } else {
          for (let i = 0; i < run.length - 1; i += 1) {
            units.add(run.slice(i, i + 2));
          }
        }
      }
      const asciiRuns = token.match(/[a-zA-Z0-9._-]{2,}/g) ?? [];
      for (const a of asciiRuns) units.add(a.toLowerCase());
    } else if (token.length >= 2) {
      units.add(token.toLowerCase());
      for (const part of token.split(/[-_.]+/)) {
        if (part.length >= 2) units.add(part.toLowerCase());
      }
    }
  }
  return Array.from(units).slice(0, 24);
}

export class LessonSkillStore {
  readonly dbPath: string;
  readonly lessonsDir: string;
  private db: DatabaseSync;
  private compiled: CompiledLessonRule[] = [];
  private closed = false;

  constructor(
    options: {
      dbPath?: string;
      memoryDir?: string;
      lessonsDir?: string;
      seedDir?: string;
      seedDefaults?: boolean;
    } = {},
  ) {
    const dir =
      options.memoryDir ??
      (options.dbPath
        ? path.dirname(path.resolve(options.dbPath))
        : resolveMemoryDir());
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : path.join(dir, 'parts-memory.db');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.lessonsDir = options.lessonsDir ?? path.join(dir, 'lessons');
    fs.mkdirSync(this.lessonsDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    this.db.exec('PRAGMA busy_timeout = 10000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA journal_size_limit = 16777216');
    this.db.exec('PRAGMA wal_autocheckpoint = 1000');
    this.db.exec(LESSON_SCHEMA);
    this.ensureSchemaMigrations();

    if (options.seedDefaults !== false) {
      this.seedMissingDefaults(options.seedDir ? [options.seedDir] : resolveDefaultSeedDirs());
    }
    this.syncFromDisk();
  }

  private ensureSchemaMigrations(): void {
    const cols = this.db.prepare('PRAGMA table_info(design_lessons)').all() as Array<{ name?: string }>;
    const existing = new Set(cols.map((c) => String(c.name ?? '')));
    const additions: Array<[string, string]> = [
      ['kind', "TEXT NOT NULL DEFAULT 'pitfall'"],
      ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
      ['tags', "TEXT NOT NULL DEFAULT '[]'"],
      ['body', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, def] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE design_lessons ADD COLUMN ${col} ${def}`);
      }
    }
  }

  private seedMissingDefaults(seedDirs: string[]): void {
    for (const seedDir of seedDirs) {
      if (!seedDir || !fs.existsSync(seedDir)) continue;
      let files: string[] = [];
      try {
        files = fs.readdirSync(seedDir).filter((f) => f.endsWith('.md'));
      } catch {
        continue;
      }
      for (const file of files) {
        const src = path.join(seedDir, file);
        const dst = path.join(this.lessonsDir, file);
        try {
          if (fs.existsSync(dst)) {
            // Refresh built-in seed lessons whenever the shipped source file is newer than the cached copy
            // (so dev edits & release upgrades take effect immediately without overwriting newer user edits).
            const srcStat = fs.statSync(src);
            const dstStat = fs.statSync(dst);
            if (srcStat.mtimeMs <= dstStat.mtimeMs + 1000) continue;
          }
          fs.copyFileSync(src, dst);
        } catch {
          // ignore unreadable seed file
        }
      }
    }
    for (const seed of BUILTIN_SEED_LESSONS) {
      const slug = seed.lesson_id?.trim().replace(/[^a-zA-Z0-9_-]/g, '-');
      if (!slug) continue;
      const dst = path.join(this.lessonsDir, `${slug}.md`);
      if (!fs.existsSync(dst)) {
        this.recordLesson(seed);
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private rowToRecord(r: Record<string, unknown>): DesignLessonRecord {
    const kind: LessonKind = r.kind === 'guideline' ? 'guideline' : 'pitfall';
    return {
      lesson_id: String(r.lesson_id),
      kind,
      title: String(r.title),
      stages: normalizeStages(safeJson<unknown>(r.stages, []), kind),
      severity: r.severity === 'blocker' ? 'blocker' : 'caution',
      pinned: Boolean(Number(r.pinned ?? 0)),
      tags: safeJson<string[]>(r.tags, []),
      lcsc_ids: safeJson<string[]>(r.lcsc_ids, []),
      mpn_patterns: safeJson<string[]>(r.mpn_patterns, []),
      catalog_codes: safeJson<string[]>(r.catalog_codes, []),
      net_patterns: safeJson<string[]>(r.net_patterns, []),
      scenario: String(r.scenario ?? ''),
      pitfall: String(r.pitfall ?? ''),
      remedy: String(r.remedy ?? ''),
      body: String(r.body ?? ''),
      trust_level:
        r.trust_level === 'board_proven' || r.trust_level === 'verified'
          ? (r.trust_level as LessonTrustLevel)
          : 'candidate',
      stale: Boolean(Number(r.stale ?? 0)),
      injected_count: Number(r.injected_count ?? 0),
      adopted_count: Number(r.adopted_count ?? 0),
      content_hash: String(r.content_hash ?? ''),
      file_path: String(r.file_path ?? ''),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  /** 将 lessons/*.md 人类编辑的卡片同步进 SQLite，并重编内存硬锚点索引。 */
  syncFromDisk(): void {
    const files = fs.existsSync(this.lessonsDir)
      ? fs.readdirSync(this.lessonsDir).filter((f) => f.endsWith('.md'))
      : [];
    const seenIds = new Set<string>();
    for (const file of files) {
      const fullPath = path.join(this.lessonsDir, file);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const parsed = parseLessonMarkdown(raw, fullPath);
        if (!parsed || !parsed.lesson_id || !parsed.title) continue;
        seenIds.add(parsed.lesson_id);
        this.upsertDbOnly(
          {
            lesson_id: parsed.lesson_id,
            kind: parsed.kind,
            title: parsed.title,
            stages: parsed.stages,
            severity: parsed.severity,
            pinned: parsed.pinned,
            tags: parsed.tags,
            lcsc_ids: parsed.lcsc_ids,
            mpn_patterns: parsed.mpn_patterns,
            catalog_codes: parsed.catalog_codes,
            net_patterns: parsed.net_patterns,
            scenario: parsed.scenario ?? '',
            pitfall: parsed.pitfall ?? '',
            remedy: parsed.remedy ?? '',
            body: parsed.body ?? '',
            trust_level: parsed.trust_level,
          },
          fullPath,
          Boolean(parsed.stale),
        );
      } catch {
        // 忽略损坏的单个 md 文件
      }
    }
    this.rebuildCompiledCache();
  }

  private rebuildCompiledCache(): void {
    const rows = this.db
      .prepare('SELECT * FROM design_lessons WHERE stale = 0')
      .all() as Array<Record<string, unknown>>;
    this.compiled = rows.map((r) => {
      const lesson = this.rowToRecord(r);
      return {
        lesson,
        lcscSet: new Set(lesson.lcsc_ids.map((id) => normalizeLcscId(id))),
        catalogSet: new Set(lesson.catalog_codes.map((c) => c.trim())),
        mpnRegexes: lesson.mpn_patterns
          .map((p) => compileWildcardRegex(p, false))
          .filter((re): re is RegExp => Boolean(re)),
        netRegexes: lesson.net_patterns
          .map((p) => compileWildcardRegex(p, true))
          .filter((re): re is RegExp => Boolean(re)),
      };
    });
  }

  private upsertDbOnly(input: RecordLessonInput, filePath: string, stale = false): DesignLessonRecord {
    const kind: LessonKind = input.kind === 'guideline' ? 'guideline' : 'pitfall';
    const id =
      input.lesson_id?.trim().replace(/[^a-zA-Z0-9_-]/g, '-') ||
      `lesson-${crypto.createHash('sha1').update(`${input.title}|${input.pitfall ?? input.body ?? ''}`).digest('hex').slice(0, 10)}`;
    const existing = this.db
      .prepare('SELECT created_at, injected_count, adopted_count FROM design_lessons WHERE lesson_id = ?')
      .get(id) as { created_at?: number; injected_count?: number; adopted_count?: number } | undefined;

    const now = Date.now();
    const record: DesignLessonRecord = {
      lesson_id: id,
      kind,
      title: input.title.trim(),
      stages: normalizeStages(input.stages, kind),
      severity: input.severity === 'blocker' ? 'blocker' : 'caution',
      pinned: input.pinned ?? kind === 'guideline',
      tags: Array.from(new Set((input.tags ?? []).map((x) => x.trim()).filter(Boolean))),
      lcsc_ids: Array.from(new Set((input.lcsc_ids ?? []).map((x) => normalizeLcscId(x)).filter(Boolean))),
      mpn_patterns: Array.from(new Set((input.mpn_patterns ?? []).map((x) => x.trim()).filter(Boolean))),
      catalog_codes: Array.from(new Set((input.catalog_codes ?? []).map((x) => x.trim()).filter(Boolean))),
      net_patterns: Array.from(new Set((input.net_patterns ?? []).map((x) => x.trim()).filter(Boolean))),
      scenario: (input.scenario ?? '').trim(),
      pitfall: (input.pitfall ?? '').trim(),
      remedy: (input.remedy ?? '').trim(),
      body: (input.body ?? '').trim(),
      trust_level: input.trust_level ?? (kind === 'guideline' ? 'verified' : 'candidate'),
      stale,
      injected_count: existing?.injected_count ?? 0,
      adopted_count: existing?.adopted_count ?? 0,
      content_hash: '',
      file_path: filePath,
      updated_at: now,
    };
    const ftsText = buildLessonFtsText(record);
    record.content_hash = crypto.createHash('sha1').update(ftsText).digest('hex');

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO design_lessons (
            lesson_id, kind, title, stages, severity, pinned, tags, lcsc_ids, mpn_patterns, catalog_codes, net_patterns,
            scenario, pitfall, remedy, body, trust_level, stale, injected_count, adopted_count,
            content_hash, file_path, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(lesson_id) DO UPDATE SET
            kind = excluded.kind,
            title = excluded.title,
            stages = excluded.stages,
            severity = excluded.severity,
            pinned = excluded.pinned,
            tags = excluded.tags,
            lcsc_ids = excluded.lcsc_ids,
            mpn_patterns = excluded.mpn_patterns,
            catalog_codes = excluded.catalog_codes,
            net_patterns = excluded.net_patterns,
            scenario = excluded.scenario,
            pitfall = excluded.pitfall,
            remedy = excluded.remedy,
            body = excluded.body,
            trust_level = excluded.trust_level,
            stale = excluded.stale,
            content_hash = excluded.content_hash,
            file_path = excluded.file_path,
            updated_at = excluded.updated_at`,
        )
        .run(
          record.lesson_id,
          record.kind,
          record.title,
          JSON.stringify(record.stages),
          record.severity,
          record.pinned ? 1 : 0,
          JSON.stringify(record.tags),
          JSON.stringify(record.lcsc_ids),
          JSON.stringify(record.mpn_patterns),
          JSON.stringify(record.catalog_codes),
          JSON.stringify(record.net_patterns),
          record.scenario,
          record.pitfall,
          record.remedy,
          record.body,
          record.trust_level,
          record.stale ? 1 : 0,
          record.injected_count,
          record.adopted_count,
          record.content_hash,
          record.file_path,
          existing?.created_at ?? now,
          now,
        );

      this.db.prepare('DELETE FROM design_lessons_fts WHERE lesson_id = ?').run(record.lesson_id);
      this.db
        .prepare('INSERT INTO design_lessons_fts (lesson_id, search_text) VALUES (?, ?)')
        .run(record.lesson_id, ftsText);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return record;
  }

  /** Agent 调用：起草或更新一条经验/规范卡片，同步落盘为人类可读 .md 卡片并刷新内存索引。 */
  recordLesson(input: RecordLessonInput): DesignLessonRecord {
    const slug =
      input.lesson_id?.trim().replace(/[^a-zA-Z0-9_-]/g, '-') ||
      `lesson-${crypto.createHash('sha1').update(`${input.title}|${input.pitfall ?? input.body ?? ''}`).digest('hex').slice(0, 10)}`;
    const filePath = path.join(this.lessonsDir, `${slug}.md`);
    const saved = this.upsertDbOnly({ ...input, lesson_id: slug }, filePath, false);
    fs.writeFileSync(filePath, serializeLessonMarkdown(saved), 'utf8');
    this.rebuildCompiledCache();
    return saved;
  }

  /** 挂载点 ②：partsService.ts 候选列表硬锚点快查（< 0.5ms 内存匹配）。 */
  matchParts(
    parts: Array<{ lcsc_id: string; mpn: string; catalog_code?: string }>,
  ): Array<{ lcsc_id: string; lesson_id: string; title: string; severity: LessonSeverity; summary: string }> {
    const out: Array<{ lcsc_id: string; lesson_id: string; title: string; severity: LessonSeverity; summary: string }> = [];
    for (const part of parts) {
      const normId = normalizeLcscId(part.lcsc_id);
      for (const rule of this.compiled) {
        if (!rule.lesson.stages.includes('selection')) continue;
        // 若规则同时要求网名组合（无单料直接命中），仅当料号/MPN 显式匹配时才给提示
        const idHit = rule.lcscSet.has(normId);
        const mpnHit = part.mpn ? rule.mpnRegexes.some((re) => re.test(part.mpn)) : false;
        if (!idHit && !mpnHit) continue;
        out.push({
          lcsc_id: normId,
          lesson_id: rule.lesson.lesson_id,
          title: rule.lesson.title,
          severity: effectiveSeverityOf(rule.lesson),
          summary: `${rule.lesson.pitfall.slice(0, 90)} → ${rule.lesson.remedy.slice(0, 90)}`,
        });
      }
    }
    return out;
  }

  /** 挂载点 ③：workflowService.ts 校验 circuit.yaml（料号 + 网名词边界组合硬锚点 + 豁免）。 */
  matchCircuitDesign(input: CircuitDesignMatchInput): LessonMatchHit[] {
    const netNames = Object.keys(input.nets ?? {});
    const waivers = input.waivers ?? {};
    const hits: LessonMatchHit[] = [];

    for (const rule of this.compiled) {
      if (!rule.lesson.stages.includes('validate')) continue;
      const hasPartConstraint =
        rule.lcscSet.size > 0 || rule.mpnRegexes.length > 0 || rule.catalogSet.size > 0;
      const hasNetConstraint = rule.netRegexes.length > 0;
      if (!hasPartConstraint && !hasNetConstraint) continue;

      let partMatched = '';
      if (hasPartConstraint) {
        for (const c of input.components ?? []) {
          const cid = c.lcsc ? normalizeLcscId(c.lcsc) : '';
          if (cid && rule.lcscSet.has(cid)) {
            partMatched = cid;
            break;
          }
          if (c.part && rule.mpnRegexes.some((re) => re.test(c.part!))) {
            partMatched = c.part;
            break;
          }
          if (c.catalog_code && rule.catalogSet.has(c.catalog_code)) {
            partMatched = c.catalog_code;
            break;
          }
        }
        if (!partMatched) continue;
      }

      let netMatched = '';
      if (hasNetConstraint) {
        for (const net of netNames) {
          if (rule.netRegexes.some((re) => re.test(net))) {
            netMatched = net;
            break;
          }
        }
        if (!netMatched) continue;
      }

      const waiverReason = waivers[rule.lesson.lesson_id]?.trim();
      const waived = Boolean(waiverReason);
      const effSeverity = effectiveSeverityOf(rule.lesson);
      hits.push({
        lesson_id: rule.lesson.lesson_id,
        title: rule.lesson.title,
        severity: rule.lesson.severity,
        effective_severity: waived ? 'caution' : effSeverity,
        waived,
        ...(waiverReason ? { waiver_reason: waiverReason } : {}),
        matched_by: [partMatched, netMatched].filter(Boolean).join(' + '),
        pitfall: rule.lesson.pitfall,
        remedy: rule.lesson.remedy,
      });
    }
    return hits;
  }

  /** 挂载点 ④：edaAuditTidyService.ts 审图针对性检查清单（严格按严重度/信任度/精确命中排序后再截断）。 */
  matchAuditChecklist(
    input: CircuitDesignMatchInput,
    limit = 3,
  ): Array<{
    lesson_id: string;
    title: string;
    matched_by: string;
    check: string;
    severity?: LessonSeverity;
    effective_severity?: LessonSeverity;
    trust_level?: LessonTrustLevel;
  }> {
    const TRUST_ORDER: Record<LessonTrustLevel, number> = {
      board_proven: 3,
      verified: 2,
      candidate: 1,
    };
    const netNames = Object.keys(input.nets ?? {});
    const waivers = input.waivers ?? {};
    const scored: Array<{
      item: {
        lesson_id: string;
        title: string;
        matched_by: string;
        check: string;
        severity: LessonSeverity;
        effective_severity: LessonSeverity;
        trust_level: LessonTrustLevel;
      };
      isBlocker: number;
      trustRank: number;
      exactHitScore: number;
      pinned: number;
    }> = [];

    for (const rule of this.compiled) {
      if (!rule.lesson.stages.includes('audit')) continue;
      let lcscHitComp: CircuitDesignMatchInput['components'][number] | undefined;
      let mpnHitComp: CircuitDesignMatchInput['components'][number] | undefined;
      for (const c of input.components ?? []) {
        if (!lcscHitComp && c.lcsc && rule.lcscSet.has(normalizeLcscId(c.lcsc))) {
          lcscHitComp = c;
        }
        if (!mpnHitComp && c.part && rule.mpnRegexes.some((re) => re.test(c.part!))) {
          mpnHitComp = c;
        }
      }
      const partHit = lcscHitComp ?? mpnHitComp;
      const netHit = netNames.find((n) => rule.netRegexes.some((re) => re.test(n)));
      if (!partHit && !netHit) continue;

      const waived = Boolean(waivers[rule.lesson.lesson_id]?.trim());
      const effSeverity: LessonSeverity = waived ? 'caution' : effectiveSeverityOf(rule.lesson);
      let exactHitScore = 0;
      if (lcscHitComp) exactHitScore += 4;
      else if (mpnHitComp) exactHitScore += 2;
      if (netHit) exactHitScore += 2;
      if (partHit && netHit) exactHitScore += 3;

      scored.push({
        item: {
          lesson_id: rule.lesson.lesson_id,
          title: rule.lesson.title,
          matched_by: [partHit?.part || partHit?.lcsc, netHit].filter(Boolean).join(' + '),
          check: `${rule.lesson.pitfall} 核查：${rule.lesson.remedy}`,
          severity: rule.lesson.severity,
          effective_severity: effSeverity,
          trust_level: rule.lesson.trust_level,
        },
        isBlocker: effSeverity === 'blocker' ? 1 : 0,
        trustRank: TRUST_ORDER[rule.lesson.trust_level] ?? 0,
        exactHitScore,
        pinned: rule.lesson.pinned ? 1 : 0,
      });
    }

    scored.sort((a, b) => {
      if (a.isBlocker !== b.isBlocker) return b.isBlocker - a.isBlocker;
      if (a.trustRank !== b.trustRank) return b.trustRank - a.trustRank;
      if (a.exactHitScore !== b.exactHitScore) return b.exactHitScore - a.exactHitScore;
      if (a.pinned !== b.pinned) return b.pinned - a.pinned;
      return a.item.lesson_id.localeCompare(b.item.lesson_id);
    });

    const capped = Math.max(0, limit);
    return scored.slice(0, capped).map((s) => s.item);
  }

  /** 语义检索经验/规范卡（支持按 stage / stages[] / kind 过滤，修正 BM25 方向并融合词覆盖度）。 */
  searchLessons(
    query: string,
    limitOrOptions: number | SearchLessonsOptions = 3,
  ): Array<{ lesson: DesignLessonRecord; score: number }> {
    const opts: SearchLessonsOptions =
      typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions ?? {};
    const limit = Math.max(1, Math.min(100, opts.limit ?? 3));
    const hasExplicitStage = opts.stage !== undefined && opts.stage !== null && String(opts.stage).trim() !== '';
    const hasExplicitStages = Array.isArray(opts.stages) && opts.stages.length > 0;
    const stageSet = new Set<LessonStage>();
    const invalidStages: string[] = [];
    if (opts.stage !== undefined && opts.stage !== null) {
      if (typeof opts.stage !== 'string') {
        invalidStages.push(String(opts.stage));
      } else {
        const normalized = opts.stage.trim();
        if (normalized !== '') {
          if (isValidLessonStage(normalized)) {
            stageSet.add(normalized);
          } else {
            invalidStages.push(normalized);
          }
        }
      }
    }
    if (opts.stages !== undefined) {
      if (!Array.isArray(opts.stages)) {
        throw new RangeError(
          `Invalid lesson stages filter: expected string array. Valid stages: ${Array.from(VALID_LESSON_STAGES).join(', ')}`,
        );
      }
      for (const raw of opts.stages) {
        const normalized = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
        if (!normalized) {
          invalidStages.push('(empty)');
          continue;
        }
        if (isValidLessonStage(normalized)) {
          stageSet.add(normalized);
        } else {
          invalidStages.push(normalized);
        }
      }
    }
    // V2-P2-03: Reject ANY invalid stage member even when mixed with valid stages (e.g. stage="bad" + stages=["audit"]).
    if (invalidStages.length > 0 || ((hasExplicitStage || hasExplicitStages) && stageSet.size === 0)) {
      const uniqueInvalid = Array.from(new Set(invalidStages));
      throw new RangeError(
        `Invalid lesson stage filter: ${uniqueInvalid.join(', ') || '(empty)'}. Valid stages: ${Array.from(VALID_LESSON_STAGES).join(', ')}`,
      );
    }
    const kindFilter = opts.kind === 'guideline' || opts.kind === 'pitfall' ? opts.kind : undefined;

    const matchesFilters = (lesson: DesignLessonRecord): boolean => {
      if (stageSet.size > 0 && !lesson.stages.some((s) => stageSet.has(s))) return false;
      if (kindFilter && lesson.kind !== kindFilter) return false;
      return true;
    };

    const rawTrimmed = query.trim();
    const cleaned = rawTrimmed
      .replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ')
      .trim();

    // 空 query 时按 stage / kind 列出目录（pinned 规范优先）
    if (!cleaned) {
      return this.listLessons(false)
        .filter(matchesFilters)
        .sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          if (a.kind !== b.kind) return a.kind === 'guideline' ? -1 : 1;
          return b.updated_at - a.updated_at;
        })
        .slice(0, limit)
        .map((lesson) => ({ lesson, score: 1 }));
    }

    // 精准命中 lesson_id 直接置顶返回
    const exact = this.getLesson(rawTrimmed);
    if (exact && !exact.stale && matchesFilters(exact)) {
      return [{ lesson: exact, score: 1 }];
    }

    const tokens = cleaned.split(/\s+/).filter(Boolean).slice(0, 12);
    const terms: string[] = [];
    for (const t of tokens) {
      if (/[\u4e00-\u9fff]/.test(t)) {
        const bi = buildCjkBigrams(t).split(/\s+/).filter(Boolean).slice(0, 6);
        if (bi.length) terms.push(`(${bi.map((x) => `"${x}"`).join(' OR ')})`);
      } else {
        terms.push(`"${t}"*`);
      }
    }
    if (terms.length === 0) return [];

    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = this.db
        .prepare(
          `SELECT l.*, bm25(design_lessons_fts) AS rank_score
           FROM design_lessons_fts f
           JOIN design_lessons l ON l.lesson_id = f.lesson_id
           WHERE l.stale = 0 AND design_lessons_fts MATCH ?
           ORDER BY rank_score ASC LIMIT ?`,
        )
        .all(terms.join(' OR '), Math.max(20, limit * 5)) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }

    const queryUnits = extractQueryUnits(rawTrimmed);
    const denom = Math.max(1, Math.min(queryUnits.length, 6));

    const scored: Array<{ lesson: DesignLessonRecord; score: number }> = [];
    for (const r of rows) {
      const lesson = this.rowToRecord(r);
      if (!matchesFilters(lesson)) continue;

      const absRank =
        typeof r.rank_score === 'number' && Number.isFinite(r.rank_score) ? Math.abs(r.rank_score) : 0;
      // SQLite FTS5 bm25() 越负越相关，absRank / (1 + absRank) 随相关性单调递增
      const bm25Score = absRank / (1 + absRank);

      const headerHaystack = [
        lesson.lesson_id,
        lesson.title,
        lesson.tags.join(' '),
        lesson.scenario,
        lesson.mpn_patterns.join(' '),
        lesson.net_patterns.join(' '),
      ]
        .join(' ')
        .toLowerCase();
      const fullHaystack = `${headerHaystack} ${lesson.pitfall} ${lesson.remedy} ${lesson.body}`.toLowerCase();

      let weightedHits = 0;
      for (const u of queryUnits) {
        if (headerHaystack.includes(u)) {
          weightedHits += 1.0;
        } else if (fullHaystack.includes(u)) {
          weightedHits += 0.65;
        }
      }
      const coverage = queryUnits.length > 0 ? Math.min(1, weightedHits / denom) : 0;
      const combined = Math.min(1, 0.35 * bm25Score + 0.65 * coverage);
      scored.push({ lesson, score: Number(combined.toFixed(4)) });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.lesson.pinned !== b.lesson.pinned) return a.lesson.pinned ? -1 : 1;
      return b.lesson.updated_at - a.lesson.updated_at;
    });
    return scored.slice(0, limit);
  }

  /** 安全栓 ④：记录注入/采纳统计，长期高注入零采纳自动标 stale 降权（guideline / pinned 豁免）；不改写内容 updated_at。 */
  recordFeedback(lessonId: string, kind: 'injected' | 'adopted'): { stale: boolean } {
    const col = kind === 'adopted' ? 'adopted_count' : 'injected_count';
    this.db
      .prepare(`UPDATE design_lessons SET ${col} = ${col} + 1 WHERE lesson_id = ?`)
      .run(lessonId);
    const row = this.db
      .prepare('SELECT kind, pinned, injected_count, adopted_count, stale, file_path FROM design_lessons WHERE lesson_id = ?')
      .get(lessonId) as
      | {
          kind?: string;
          pinned?: number;
          injected_count?: number;
          adopted_count?: number;
          stale?: number;
          file_path?: string;
        }
      | undefined;
    if (!row) return { stale: false };
    // 规范卡或 pinned 卡片豁免自动 stale 衰减
    if (row.pinned || row.kind === 'guideline') {
      return { stale: Boolean(row.stale) };
    }
    const injected = Number(row.injected_count ?? 0);
    const adopted = Number(row.adopted_count ?? 0);
    const shouldStale = injected >= 10 && adopted / injected < 0.05;
    if (shouldStale && !row.stale) {
      this.db.prepare('UPDATE design_lessons SET stale = 1 WHERE lesson_id = ?').run(lessonId);
      const updated = this.getLesson(lessonId);
      if (updated && updated.file_path) {
        try {
          fs.writeFileSync(updated.file_path, serializeLessonMarkdown(updated), 'utf8');
        } catch {
          // ignore
        }
      }
      this.rebuildCompiledCache();
      return { stale: true };
    }
    return { stale: Boolean(row.stale) };
  }

  reloadFromDb(): void {
    this.rebuildCompiledCache();
  }

  getLesson(lessonId: string): DesignLessonRecord | null {
    const row = this.db
      .prepare('SELECT * FROM design_lessons WHERE lesson_id = ?')
      .get(lessonId) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  listLessons(includeStale = false): DesignLessonRecord[] {
    const rows = (
      includeStale
        ? this.db.prepare('SELECT * FROM design_lessons ORDER BY pinned DESC, updated_at DESC').all()
        : this.db.prepare('SELECT * FROM design_lessons WHERE stale = 0 ORDER BY pinned DESC, updated_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToRecord(r));
  }

  /** 就地编辑经验/规范卡片（支持切换 pinned / stale / severity / trust_level / 内容），同步回写 .md 源文件。 */
  patchLesson(
    lessonId: string,
    patch: Partial<RecordLessonInput> & { stale?: boolean },
  ): DesignLessonRecord | null {
    const existing = this.getLesson(lessonId);
    if (!existing) return null;
    const nextKind: LessonKind = patch.kind === 'guideline' || patch.kind === 'pitfall' ? patch.kind : existing.kind;
    const nextStale = typeof patch.stale === 'boolean' ? patch.stale : existing.stale;
    const merged: RecordLessonInput = {
      lesson_id: existing.lesson_id,
      kind: nextKind,
      title: typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : existing.title,
      stages: Array.isArray(patch.stages) ? patch.stages : existing.stages,
      severity: patch.severity === 'blocker' || patch.severity === 'caution' ? patch.severity : existing.severity,
      pinned: typeof patch.pinned === 'boolean' ? patch.pinned : existing.pinned,
      tags: Array.isArray(patch.tags) ? patch.tags : existing.tags,
      lcsc_ids: Array.isArray(patch.lcsc_ids) ? patch.lcsc_ids : existing.lcsc_ids,
      mpn_patterns: Array.isArray(patch.mpn_patterns) ? patch.mpn_patterns : existing.mpn_patterns,
      catalog_codes: Array.isArray(patch.catalog_codes) ? patch.catalog_codes : existing.catalog_codes,
      net_patterns: Array.isArray(patch.net_patterns) ? patch.net_patterns : existing.net_patterns,
      scenario: typeof patch.scenario === 'string' ? patch.scenario : existing.scenario,
      pitfall: typeof patch.pitfall === 'string' ? patch.pitfall : existing.pitfall,
      remedy: typeof patch.remedy === 'string' ? patch.remedy : existing.remedy,
      body: typeof patch.body === 'string' ? patch.body : existing.body,
      trust_level:
        patch.trust_level === 'board_proven' || patch.trust_level === 'verified' || patch.trust_level === 'candidate'
          ? patch.trust_level
          : existing.trust_level,
    };
    const filePath = existing.file_path || path.join(this.lessonsDir, `${existing.lesson_id}.md`);
    const saved = this.upsertDbOnly(merged, filePath, nextStale);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, serializeLessonMarkdown(saved), 'utf8');
    } catch {
      // ignore disk write failure
    }
    this.rebuildCompiledCache();
    return saved;
  }

  /** 删除经验/规范卡片（同步删除 SQLite、FTS5 与磁盘 .md 源文件）。 */
  deleteLesson(lessonId: string): boolean {
    const existing = this.getLesson(lessonId);
    if (!existing) return false;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM design_lessons WHERE lesson_id = ?').run(existing.lesson_id);
      this.db.prepare('DELETE FROM design_lessons_fts WHERE lesson_id = ?').run(existing.lesson_id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (existing.file_path && fs.existsSync(existing.file_path)) {
      try {
        fs.rmSync(existing.file_path, { force: true });
      } catch {
        // ignore
      }
    }
    this.rebuildCompiledCache();
    return true;
  }
}

let singletonLessonStore: { key: string; store: LessonSkillStore } | null = null;
let lessonStoreLeaseCount = 0;

export function getLessonSkillStore(): LessonSkillStore {
  const key = resolveMemoryDir();
  if (!singletonLessonStore || singletonLessonStore.key !== key) {
    try {
      singletonLessonStore?.store.close();
    } catch {
      // ignore
    }
    singletonLessonStore = { key, store: new LessonSkillStore({ memoryDir: key }) };
  }
  return singletonLessonStore.store;
}
export function acquireLessonSkillStoreLease(): () => void {
  lessonStoreLeaseCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseLessonSkillStoreLease();
  };
}
export function releaseLessonSkillStoreLease(): void {
  lessonStoreLeaseCount = Math.max(0, lessonStoreLeaseCount - 1);
  if (lessonStoreLeaseCount === 0) {
    resetLessonSkillStore({ force: true });
  }
}
export function reloadLessonSkillStoreIfLoaded(memoryDir?: string): void {
  if (!singletonLessonStore) return;
  if (memoryDir && path.resolve(singletonLessonStore.key) !== path.resolve(memoryDir)) return;
  try {
    singletonLessonStore.store.reloadFromDb();
  } catch {
    // ignore
  }
}
export function isLessonSkillStoreLoaded(): boolean {
  return singletonLessonStore !== null;
}
export function resetLessonSkillStore(opts: { force?: boolean } = {}): void {
  if (!opts.force && lessonStoreLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    lessonStoreLeaseCount = 0;
  }
  try {
    singletonLessonStore?.store.close();
  } catch {
    // ignore
  }
  singletonLessonStore = null;
}
