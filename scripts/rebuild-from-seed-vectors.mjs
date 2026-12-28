#!/usr/bin/env bun
/**
 * 按种子向量库 (parts-vectors-seed.db / series_vector_refs) 重建 parts-memory.db。
 * - 每个系列代表料 rep_lcsc_id 通过 JLCEDA Pro `eda.lib_Device.getByLcscIds`（100 颗/批）取全量工程参数；
 * - catalog_code / catalog_name 直接取自 series_vector_refs（100% 官方，零未知品类）；
 * - 默认写入 release/ 之外的 data/memory/parts-memory.db，断点续跑（已存在 lcsc_id 跳过）；
 * - 未命中的 C 编号写入 data/memory/rebuild-misses.json 以便后续补采。
 *
 * 用法: bun scripts/rebuild-from-seed-vectors.mjs [--db data/memory/parts-memory.db] [--session <id>] [--batch 100] [--no-pack]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';

class DatabaseSync {
  constructor(location, opts = {}) {
    this.readonly = Boolean(opts.readOnly ?? opts.readonly);
    this.raw = new Database(location, this.readonly ? { readonly: true } : { create: true });
    this.closed = false;
  }
  exec(sql) {
    this.raw.exec(sql);
  }
  prepare(sql) {
    const stmt = this.raw.prepare(sql);
    return {
      all: (...params) => stmt.all(...params),
      get: (...params) => {
        const row = stmt.get(...params);
        return row === null ? undefined : row;
      },
      run: (...params) => stmt.run(...params),
    };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.readonly) {
      try {
        this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore on locked or read-only databases.
      }
    }
    this.raw.close(true);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const catalogMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscCatalogStore.js`);

const args = {
  db: path.join(repoRoot, 'data', 'memory', 'parts-memory.db'),
  seed: path.join(repoRoot, 'packages', 'agent-assets', 'memory', 'parts-vectors-seed.db'),
  session: '',
  batch: 100,
  pack: true,
  exe: 'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
};
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--db') args.db = path.resolve(process.argv[++i]);
  else if (a === '--seed') args.seed = path.resolve(process.argv[++i]);
  else if (a === '--session') args.session = process.argv[++i];
  else if (a === '--batch') args.batch = Math.max(1, Math.min(100, Number(process.argv[++i]) || 100));
  else if (a === '--no-pack') args.pack = false;
}

function lceda(cliArgs, timeout = 120000) {
  const r = spawnSync(args.exe, cliArgs, { encoding: 'utf8', timeout, maxBuffer: 200 * 1024 * 1024 });
  const out = (r.stdout || '').trim();
  const start = out.indexOf('{');
  if (start < 0) throw new Error(`lceda-pro 无输出: ${r.error?.message || r.stderr || ''}`.slice(0, 300));
  return JSON.parse(out.slice(start));
}

if (!args.session) {
  const s = lceda(['session', 'list'], 20000);
  const alive = (s.value || []).find((x) => x.status === 'alive');
  if (!alive) throw new Error('未找到存活的 JLCEDA Pro 会话，请先打开嘉立创EDA专业版');
  args.session = alive.sessionId;
}

const META_SKIP = new Set([
  'Supplier Part', 'Manufacturer', 'Manufacturer Part', 'Supplier Footprint', 'JLCPCB Part Class', 'Datasheet',
  'Supplier', 'Add into BOM', 'Convert to PCB', 'Symbol', 'Designator', 'Footprint', '3D Model', '3D Model Title',
  '3D Model Transform', 'Name', 'LCSC Part Name',
]);

function mapValueAttr(catCode, k) {
  if (k !== 'Value') return { code: k, name: k };
  if (catCode.startsWith('0101')) return { code: 'param_10835_n', name: '阻值' };
  if (catCode.startsWith('0102')) return { code: 'param_10951_n', name: '容值' };
  if (catCode.startsWith('0103')) return { code: 'inductance', name: '电感值' };
  return { code: k, name: k };
}

function buildPart(dev, ref) {
  const op = dev?.otherProperty || {};
  const code = String(op['Supplier Part'] || '').trim().toUpperCase();
  if (!/^C\d{1,9}$/.test(code) || /^C99\d{7,}$/.test(code)) return null;
  const model = String(op['Manufacturer Part'] || dev.name || '').trim();
  if (!model) return null;
  const cls = String(op['JLCPCB Part Class'] || '').toLowerCase();
  const libraryType = cls.includes('basic') ? 'basic' : cls.includes('prefer') ? 'preferred' : 'extended';
  const pkg = String(op['Supplier Footprint'] || dev.model3DName || '').trim();
  const attrs = [];
  let features = '';
  for (const [k, v] of Object.entries(op)) {
    if (META_SKIP.has(k)) continue;
    const val = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
    if (!val || val === '-' || val === '--' || val.startsWith('={')) continue;
    if (k === 'Features') features = val;
    const m = mapValueAttr(ref.catalog_code, k);
    attrs.push({ code: m.code, name: m.name, value: val });
  }
  const partName = String(op['LCSC Part Name'] || '').trim();
  const desc = [partName, String(dev.description || '').trim(), features].filter(Boolean).join(' | ');
  if (attrs.length < 1 && !desc) return null;
  const bullets = features ? features.split(/[；;]/).map((s) => s.trim()).filter(Boolean) : partName ? [partName] : [];
  return {
    part: {
      lcscId: code,
      itemId: 0,
      catalogCode: ref.catalog_code,
      catalogName: ref.catalog_name || '',
      catalogNameEn: '',
      productModel: model,
      productName: partName || model,
      package: pkg,
      description: desc,
      featureBullets: bullets,
      stock: 0,
      libraryType,
      brand: String(op.Manufacturer || '').trim(),
      attrs,
      datasheetUrl: String(op.Datasheet || '').trim(),
      fetchedAt: Date.now(),
    },
    extra: { library_type: libraryType, package: pkg, source: 'seed_vector_rebuild_jlceda' },
  };
}

fs.mkdirSync(path.dirname(args.db), { recursive: true });
const seed = new DatabaseSync(args.seed, { readOnly: true });
const refs = seed.prepare('SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs').all();
seed.close();

const store = new catalogMod.LcscCatalogStore({ dbPath: args.db });
store.db.exec('PRAGMA busy_timeout = 15000;');
const existing = new Set(store.db.prepare('SELECT lcsc_id FROM parts').all().map((r) => String(r.lcsc_id).toUpperCase()));
const missFile = path.join(path.dirname(args.db), 'rebuild-misses.json');
const prevMiss = fs.existsSync(missFile) ? new Set(JSON.parse(fs.readFileSync(missFile, 'utf8'))) : new Set();
const refByCode = new Map(refs.map((r) => [String(r.rep_lcsc_id).toUpperCase(), r]));
const todo = refs.filter((r) => !existing.has(String(r.rep_lcsc_id).toUpperCase()) && !prevMiss.has(String(r.rep_lcsc_id).toUpperCase()));
console.log(`[rebuild] seed=${refs.length} 已有=${existing.size} 已知未命中=${prevMiss.size} 待取=${todo.length} session=${args.session} -> ${args.db}`);

const tmpJs = path.join(os.tmpdir(), `rebuild-seed-${process.pid}.js`);
const misses = new Set(prevMiss);
let added = 0;
let failedBatches = 0;
const t0 = Date.now();
for (let i = 0; i < todo.length; i += args.batch) {
  const chunk = todo.slice(i, i + args.batch).map((r) => String(r.rep_lcsc_id).toUpperCase());
  fs.writeFileSync(tmpJs, `const res = await eda.lib_Device.getByLcscIds(${JSON.stringify(chunk)});\nreturn (Array.isArray(res) ? res : []).map(d => ({ name: d?.name, description: d?.description, model3DName: d?.model3DName, otherProperty: d?.otherProperty }));`);
  let devs = null;
  for (let attempt = 0; attempt < 3 && !devs; attempt += 1) {
    try {
      const r = lceda(['invoke', '--session', args.session, '--code-file', tmpJs, '--timeout', '90000']);
      if (r.ok && Array.isArray(r.value)) devs = r.value;
      else throw new Error(JSON.stringify(r.error || r).slice(0, 200));
    } catch (e) {
      console.warn(`[batch ${i / args.batch}] 第${attempt + 1}次失败: ${e.message}`);
      await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
    }
  }
  if (!devs) { failedBatches += 1; continue; }
  const got = new Set();
  for (const d of devs) {
    const code = String(d?.otherProperty?.['Supplier Part'] || '').toUpperCase();
    const ref = refByCode.get(code);
    if (!ref || got.has(code)) continue;
    const mapped = buildPart(d, ref);
    if (!mapped) continue;
    try {
      store.upsertOfficialPart(mapped.part, mapped.extra);
      got.add(code);
      added += 1;
    } catch (e) {
      if (added < 5) console.warn('[upsert-err]', code, e.message);
    }
  }
  for (const c of chunk) if (!got.has(c)) misses.add(c);
  const done = Math.min(i + args.batch, todo.length);
  if ((i / args.batch) % 10 === 0 || done === todo.length) {
    try { store.checkpointPassive(); } catch { /* ignore */ }
    fs.writeFileSync(missFile, JSON.stringify([...misses]));
    const el = (Date.now() - t0) / 1000;
    const eta = (el / done) * (todo.length - done);
    console.log(`[rebuild] ${done}/${todo.length} 新增=${added} 未命中=${misses.size} 失败批=${failedBatches} 用时=${el.toFixed(0)}s ETA=${(eta / 60).toFixed(1)}min`);
  }
}
fs.writeFileSync(missFile, JSON.stringify([...misses]));
try { fs.unlinkSync(tmpJs); } catch { /* ignore */ }

console.log('[finalize] rebuildSeriesIndex...', store.rebuildSeriesIndex());
console.log('[finalize] rebuildCompactFts...', store.rebuildCompactFts({ purgeCustomerSmt: true }));
console.log('[stats]', store.getStats());
store.close();

if (args.pack) {
  const db = new DatabaseSync(args.db);
  db.exec('ANALYZE; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE; VACUUM;');
  const qc = db.prepare('PRAGMA quick_check').get();
  db.close();
  const mb = fs.statSync(args.db).size / 1048576;
  console.log(`[pack] ${args.db} -> ${mb.toFixed(2)} MB (${mb <= 500 ? 'PASS' : 'EXCEEDED'}) quick_check=${Object.values(qc)[0]}`);
}
console.log(`[done] 新增=${added} 未命中=${misses.size} 失败批=${failedBatches} 耗时=${((Date.now() - t0) / 60000).toFixed(1)}min`);
