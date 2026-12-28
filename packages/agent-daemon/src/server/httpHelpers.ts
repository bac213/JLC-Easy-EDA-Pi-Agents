// Extracted from src/server.ts
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { ModuleSourceType, ModuleTrustLevel } from '../tools/subcircuitStore.js';
import { getProjectGitHistory, getProjectSemanticDiff, readProjectFileAtRef } from '../tools/eprj3GitService.js';
import { readEprj3Tree } from '../tools/eprj3SemanticService.js';
import { isEprj3ProjectDir } from '../tools/eprj3WorkspaceService.js';

export const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export class InvalidJsonBodyError extends Error {
  constructor(message = '请求体不是合法的 JSON 对象') {
    super(message);
    this.name = 'InvalidJsonBodyError';
  }
}

export const ALLOWED_MODULE_SOURCE_TYPES: ReadonlySet<ModuleSourceType> = new Set<ModuleSourceType>([
  'local',
  'oshwhub',
  'github_open_eda',
  'vendor_evb',
]);

export const ALLOWED_MODULE_TRUST_LEVELS: ReadonlySet<ModuleTrustLevel> = new Set<ModuleTrustLevel>([
  'candidate',
  'community_verified',
  'verified',
  'board_proven',
]);

export const MAX_KNOWLEDGE_SEARCH_LIMIT = 12;

export function clampKnowledgeLimit(raw: unknown, fallback = 5, max = MAX_KNOWLEDGE_SEARCH_LIMIT): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(1, Math.min(max, Math.floor(raw)))
    : fallback;
}

export function requestObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('请求参数须为 JSON 对象');
  return value as Record<string, unknown>;
}

export function requestString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`请提供有效的 ${field}`);
  return value;
}

export function optionalRequestString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requestString(value, field);
}

export function optionalRequestBoolean(value: unknown, field: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`${field} 须为布尔值`);
  return value;
}

export function requestArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${field} 须为数组`);
  return value;
}

export function requestIds(value: unknown): string[] | undefined {
  return value === undefined ? undefined : requestArray(value, 'ids').map(id => requestString(id, 'id'));
}

export async function requestEprj3Dir(value: unknown): Promise<string> {
  const dir = path.resolve(requestString(value, 'projectDir'));
  if (!await isEprj3ProjectDir(dir)) throw new TypeError('projectDir 中未找到 .eprj3 工程索引');
  return dir;
}

export const eprj3ReadRoutes = new Map<string, (dir: string, query: URLSearchParams) => Promise<object>>([
  ['/api/eda/eprj3/tree', dir => readEprj3Tree(dir)],
  ['/api/eda/eprj3/git/history', (dir, query) => getProjectGitHistory(dir, Number(query.get('limit') ?? 30))],
  ['/api/eda/eprj3/git/diff', (dir, query) => getProjectSemanticDiff(dir, {
    baseRef: query.get('baseRef') || undefined,
    headRef: query.get('headRef') || undefined,
    relPath: query.get('relPath') || undefined,
  })],
  ['/api/eda/eprj3/file', (dir, query) => readProjectFileAtRef(
    dir, requestString(query.get('relPath'), 'relPath'), query.get('ref') || undefined,
  )],
]);

export function openDefaultBrowser(url: string): void {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

export async function resolveUiDistDir(explicit: string | undefined, baseDir: string): Promise<string> {
  if (explicit) return explicit;
  // 1. Standalone release layout: release/agent/dist -> ../web-ui
  const releaseUi = path.resolve(baseDir, '..', 'web-ui');
  try {
    await fs.access(path.join(releaseUi, 'index.html'));
    return releaseUi;
  } catch {
    // 2. Monorepo dev layout: packages/agent-daemon/dist -> ../../web-ui/dist
    return path.resolve(baseDir, '..', '..', 'web-ui', 'dist');
  }
}

export async function serveStaticUi(
  urlPath: string,
  uiDistDir: string,
  res: http.ServerResponse,
): Promise<void> {
    const safeRel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const filePath = path.join(uiDistDir, safeRel);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      try {
        const indexData = await fs.readFile(path.join(uiDistDir, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(indexData);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('The daemon does not serve a UI. Start the console: `bun scripts/launch.mjs` (release) or `bun scripts/launch-pinion.mjs` (repo).');
      }
    }
}

