/**
 * P2-B7: 蒸馏包向量持久化（复用 `parts-vectors.db`）。
 *
 * 仅新增一张轻量表 `distilled_pack_vectors`，不修改 PartsMemoryStore 的既有 3 表 schema：
 * 该表在**首次使用蒸馏包向量持久化时才惰性创建**，因此从未触发蒸馏包检索的实例其
 * `parts-vectors.db` 仍严格只有 embedding_spaces / entity_embeddings / series_vector_refs 三张表。
 *
 * 失效规则（读取时强校验）：pack_fingerprint + collection + space_id 全部相等，且 content_hash 一致才命中。
 * 磁盘不可用 / 只读 / 损坏时 open 返回 null，或读写方法静默降级，绝不阻断检索（调用方回退纯内存缓存）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from './sqliteCompat.js';
import { resolveMemoryDir, resolvePiHomeDir } from './toolsConfig.js';

export const DISTILLED_PACK_VECTORS_TABLE = 'distilled_pack_vectors';

const DISTILLED_VECTOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${DISTILLED_PACK_VECTORS_TABLE} (
  pack_fingerprint TEXT NOT NULL,
  collection TEXT NOT NULL,
  space_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  vector_blob BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pack_fingerprint, collection, space_id, doc_id)
);
`;

export interface DistilledPackVectorEntry {
  docId: string;
  contentHash: string;
  vector: number[];
}

export interface DistilledPackVectorKey {
  packFingerprint: string;
  collection: string;
  spaceId: string;
}

/** distilledRagPack 依赖的最小接口（便于测试注入假实现）。 */
export interface DistilledPackVectorStoreLike {
  /** 读取指定 docIds 的持久向量；仅返回 content_hash 与 expectedHashes 一致的条目。 */
  loadVectors(key: DistilledPackVectorKey, expectedHashes: ReadonlyMap<string, string>): DistilledPackVectorEntry[];
  /** 批量写回（同一事务）；失败静默返回 false。 */
  saveVectors(key: DistilledPackVectorKey, entries: DistilledPackVectorEntry[]): boolean;
  /** 可选：清理同一包路径前缀下的过期指纹。 */
  purgeStaleFingerprints?(packPathPrefix: string, keepFingerprint: string): number;
  close(): void;
}

function encodeVector(vec: number[]): Buffer {
  const f32 = Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function decodeVector(blob: unknown): number[] | null {
  if (!blob || typeof (blob as { byteLength?: unknown }).byteLength !== 'number') return null;
  const u8 = blob as Uint8Array;
  if (u8.byteLength === 0 || u8.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return Array.from(new Float32Array(copy.buffer));
}

export class DistilledPackVectorStore implements DistilledPackVectorStoreLike {
  readonly dbPath: string;
  private db: DatabaseSync | null;
  private writable = true;

  private constructor(dbPath: string, db: DatabaseSync) {
    this.dbPath = dbPath;
    this.db = db;
  }

  /** 打开（或惰性创建）`<memoryDir>/parts-vectors.db` 中的 distilled_pack_vectors；任何失败返回 null。 */
  static open(memoryDir?: string): DistilledPackVectorStore | null {
    let db: DatabaseSync | null = null;
    try {
      const dir = memoryDir ?? resolveMemoryDir();
      fs.mkdirSync(dir, { recursive: true });
      const dbPath = path.join(dir, 'parts-vectors.db');
      db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 3000');
        db.exec('PRAGMA journal_mode = WAL');
      } catch {
        // read-only FS: pragmas may fail; continue
      }
      const store = new DistilledPackVectorStore(dbPath, db);
      try {
        db.exec(DISTILLED_VECTOR_SCHEMA);
      } catch {
        // 无法建表（只读）：若表已存在仍可读，否则读时静默失败 → 空结果
        store.writable = false;
      }
      return store;
    } catch {
      try {
        db?.close();
      } catch {
        // ignore
      }
      return null;
    }
  }

  loadVectors(
    key: DistilledPackVectorKey,
    expectedHashes: ReadonlyMap<string, string>,
  ): DistilledPackVectorEntry[] {
    const db = this.db;
    if (!db || expectedHashes.size === 0) return [];
    const out: DistilledPackVectorEntry[] = [];
    try {
      const ids = Array.from(expectedHashes.keys());
      const CHUNK = 200;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = db
          .prepare(
            `SELECT doc_id, content_hash, vector_blob FROM ${DISTILLED_PACK_VECTORS_TABLE}
             WHERE pack_fingerprint = ? AND collection = ? AND space_id = ? AND doc_id IN (${placeholders})`,
          )
          .all(key.packFingerprint, key.collection, key.spaceId, ...chunk) as Array<{
          doc_id: string;
          content_hash: string;
          vector_blob: unknown;
        }>;
        for (const row of rows) {
          if (expectedHashes.get(row.doc_id) !== row.content_hash) continue;
          const vector = decodeVector(row.vector_blob);
          if (!vector) continue;
          out.push({ docId: row.doc_id, contentHash: row.content_hash, vector });
        }
      }
    } catch {
      return out;
    }
    return out;
  }

  saveVectors(key: DistilledPackVectorKey, entries: DistilledPackVectorEntry[]): boolean {
    const db = this.db;
    if (!db || !this.writable || entries.length === 0) return false;
    try {
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO ${DISTILLED_PACK_VECTORS_TABLE}
           (pack_fingerprint, collection, space_id, doc_id, content_hash, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = Date.now();
      db.exec('BEGIN');
      try {
        for (const e of entries) {
          if (!Array.isArray(e.vector) || e.vector.length === 0) continue;
          stmt.run(key.packFingerprint, key.collection, key.spaceId, e.docId, e.contentHash, encodeVector(e.vector), now);
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      return true;
    } catch {
      this.writable = false;
      return false;
    }
  }

  /** 清理同一蒸馏包路径下过期指纹（包文件变更后旧 mtime/size 的向量不再可能命中）。 */
  purgeStaleFingerprints(packPathPrefix: string, keepFingerprint: string): number {
    const db = this.db;
    if (!db || !this.writable || !packPathPrefix) return 0;
    try {
      const res = db
        .prepare(
          `DELETE FROM ${DISTILLED_PACK_VECTORS_TABLE}
           WHERE substr(pack_fingerprint, 1, length(?)) = ? AND pack_fingerprint <> ?`,
        )
        .run(packPathPrefix, packPathPrefix, keepFingerprint) as { changes?: number | bigint };
      return Number(res?.changes ?? 0);
    } catch {
      return 0;
    }
  }

  /** 诊断：当前持久化行数（失败返回 0）。 */
  countRows(): number {
    try {
      const row = this.db?.prepare(`SELECT COUNT(*) AS n FROM ${DISTILLED_PACK_VECTORS_TABLE}`).get() as
        | { n?: number | bigint }
        | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      // ignore
    }
    this.db = null;
  }
}

/** 打开蒸馏包向量持久库；失败返回 null（调用方回退纯内存缓存）。 */
export function openDistilledPackVectorStore(memoryDir?: string): DistilledPackVectorStore | null {
  return DistilledPackVectorStore.open(memoryDir);
}
