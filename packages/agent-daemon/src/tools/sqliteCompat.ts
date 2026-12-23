/**
 * Runtime-neutral synchronous SQLite adapter (`bun:sqlite` on Bun, `node:sqlite` on Node).
 *
 * Why this exists:
 * Bun 1.4's `node:sqlite` compatibility layer uses deferred `sqlite3_close_v2` without
 * synchronously finalizing open statements on `close()`, which leaves `.db`/`.db-wal` file
 * handles locked on Windows (`EBUSY` on rename/delete, uncheckpointed WAL on immediate copy).
 * Using `bun:sqlite` natively when running on Bun (`db.close(true)`) releases file handles
 * deterministically and checkpoints WAL before closing, while keeping identical API semantics
 * (`get()` returning `undefined` on miss, `all()`, `run()`, `exec()`, `close()`) and full
 * fallback compatibility with Node's `node:sqlite`.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface SqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): SqliteRunResult;
}

interface BunSqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
}

interface BunSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): BunSqliteStatement;
  close(throwOnError?: boolean): void;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type BunSqliteModule = {
  Database: new (filename: string, options?: { create?: boolean; readonly?: boolean }) => BunSqliteDatabase;
};

type NodeSqliteModule = {
  DatabaseSync: new (location: string) => NodeSqliteDatabase;
};

const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

let cachedBunCtor: BunSqliteModule['Database'] | null = null;
let cachedNodeCtor: NodeSqliteModule['DatabaseSync'] | null = null;

function getBunDatabaseCtor(): BunSqliteModule['Database'] {
  if (!cachedBunCtor) {
    const mod = require('bun:sqlite') as BunSqliteModule;
    cachedBunCtor = mod.Database;
  }
  return cachedBunCtor;
}

function getNodeDatabaseCtor(): NodeSqliteModule['DatabaseSync'] {
  if (!cachedNodeCtor) {
    const mod = require('node:sqlite') as NodeSqliteModule;
    cachedNodeCtor = mod.DatabaseSync;
  }
  return cachedNodeCtor;
}

export class DatabaseSync {
  private readonly raw: BunSqliteDatabase | NodeSqliteDatabase;
  private readonly isBun: boolean;
  private closed = false;

  constructor(location: string) {
    if (isBunRuntime) {
      const BunDatabase = getBunDatabaseCtor();
      this.raw = new BunDatabase(location, { create: true });
      this.isBun = true;
    } else {
      const NodeDatabaseSync = getNodeDatabaseCtor();
      this.raw = new NodeDatabaseSync(location);
      this.isBun = false;
    }
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this.raw.prepare(sql);
    if (!this.isBun) {
      return stmt as SqliteStatement;
    }
    const bunStmt = stmt as BunSqliteStatement;
    return {
      all(...params: unknown[]): unknown[] {
        return bunStmt.all(...params);
      },
      get(...params: unknown[]): unknown {
        const row = bunStmt.get(...params);
        // Match `node:sqlite` semantics: missing row returns `undefined`, not `null`.
        return row === null ? undefined : row;
      },
      run(...params: unknown[]): SqliteRunResult {
        return bunStmt.run(...params);
      },
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.isBun) {
      const bunDb = this.raw as BunSqliteDatabase;
      // Flush WAL into the main DB file before closing when possible so immediate file
      // copies/renames (e.g. seed export or legacy DB migration) see all committed pages.
      try {
        bunDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore on read-only databases or when another handle holds a lock.
      }
      // `close(true)` synchronously finalizes all active statements and releases OS locks.
      bunDb.close(true);
    } else {
      (this.raw as NodeSqliteDatabase).close();
    }
  }
}
