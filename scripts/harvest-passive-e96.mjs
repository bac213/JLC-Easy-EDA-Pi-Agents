#!/usr/bin/env bun
/**
 * 温和定向补采无源器件（E96 贴片电阻 + 常用 MLCC + 经典电感/磁珠/精密薄膜/合金采样系列）
 * 直接通过国内官方 pro.lceda.cn/api/eda/product/search 批量翻页写入同一个 lcsc-catalog.db（0 新表）。
 *
 * 特性：
 * - 两段式：Stage A 按厂家经典工程系列翻页（高效吃下整套 E96 与无源系列）；
 *           Stage B 自动扫描 0402/0603/0805/1206 的 E96 覆盖缺口并定向补漏；
 * - 严格过滤 C99* 客户贴片伪料号、零库存散料；
 * - 温和低并发（默认 concurrency=2, delayMs=420）+ 5 次限速熔断保护 IP；
 * - 结束后自动运行 rebuildSeriesIndex() 重建全量有源 + 无源系列索引。
 */

import fs from 'node:fs';
import path from 'node:path';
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

const catalogMod = await import(
  `file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/lcscCatalogStore.js`
);

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PSEUDO_C99_RE = /^C99\d{7,}$/i;
const LCSC_RE = /^C\d{3,}$/i;

// 标准 E96 基数表（96 个值）
const E96_BASE = [
  1.0, 1.02, 1.05, 1.07, 1.1, 1.13, 1.15, 1.18, 1.21, 1.24, 1.27, 1.3,
  1.33, 1.37, 1.4, 1.43, 1.47, 1.5, 1.54, 1.58, 1.62, 1.65, 1.69, 1.74,
  1.78, 1.82, 1.87, 1.91, 1.96, 2.0, 2.05, 2.1, 2.15, 2.21, 2.26, 2.32,
  2.37, 2.43, 2.49, 2.55, 2.61, 2.67, 2.74, 2.8, 2.87, 2.94, 3.01, 3.09,
  3.16, 3.24, 3.32, 3.4, 3.48, 3.57, 3.65, 3.74, 3.83, 3.92, 4.02, 4.12,
  4.22, 4.32, 4.42, 4.53, 4.64, 4.75, 4.87, 4.99, 5.11, 5.23, 5.36, 5.49,
  5.62, 5.76, 5.9, 6.04, 6.19, 6.34, 6.49, 6.65, 6.81, 6.98, 7.15, 7.32,
  7.5, 7.68, 7.87, 8.06, 8.25, 8.45, 8.66, 8.87, 9.09, 9.31, 9.53, 9.76,
];

const FALLBACK_CATALOG_CODES = {
  '贴片电阻': '010106',
  '电流采样电阻/分流器': '010120',
  '电流检测电阻': '010120',
  '排阻': '010103',
  '插件电阻': '010133',
  '可调电阻/电位器': '010109',
  '贴片电容(MLCC)': '010201',
  '贴片电容': '010201',
  '钽电容': '010202',
  '直插铝电解电容': '010203',
  '贴片型铝电解电容': '010204',
  '安规电容': '010209',
  '聚丙烯膜电容(CBB)': '010214',
  '固态电容': '010216',
  '贴片电感': '010302',
  '功率电感': '010305',
  '一体成型电感': '010324',
  '共模滤波器': '010315',
  '共模电感': '010315',
  '网口变压器': '010304',
  '色环/插件电感': '010323',
  '磁珠': '01171512',
  '贴片磁珠': '01171512',
  'NTC热敏电阻': '013625',
  '超级电容': '010212',
  '法拉电容': '010212',
  '铝电解电容': '010203',
  '贴片电解电容': '010204',
};

const SERIES_TARGETS = [
  // 1. 厚声 UNI-ROYAL 1% 厚膜（主力铺满 E96，覆盖 0201~2512）
  { kw: '0402WGF', pages: 18, fallbackCat: '010106' },
  { kw: '0603WAF', pages: 18, fallbackCat: '010106' },
  { kw: '0805W8F', pages: 18, fallbackCat: '010106' },
  { kw: '1206W4F', pages: 16, fallbackCat: '010106' },
  { kw: '0201WMF', pages: 10, fallbackCat: '010106' },
  { kw: '2010W2F', pages: 4, fallbackCat: '010106' },
  { kw: '25121WF', pages: 8, fallbackCat: '010106' },
  // 2. 国巨 YAGEO 厚膜（全封装补充 + 车规）
  { kw: 'RC0201FR-07', pages: 4, fallbackCat: '010106' },
  { kw: 'RC0402FR-07', pages: 6, fallbackCat: '010106' },
  { kw: 'RC0603FR-07', pages: 6, fallbackCat: '010106' },
  { kw: 'RC0805FR-07', pages: 6, fallbackCat: '010106' },
  { kw: 'RC1206FR-07', pages: 6, fallbackCat: '010106' },
  { kw: 'RC2512FK-07', pages: 4, fallbackCat: '010106' },
  // 3. 精密低温漂薄膜电阻（0.1% / 10~25ppm）
  { kw: 'RT0402', pages: 4, fallbackCat: '010106' },
  { kw: 'RT0603', pages: 4, fallbackCat: '010106' },
  { kw: 'RT0805', pages: 4, fallbackCat: '010106' },
  { kw: 'RT1206', pages: 3, fallbackCat: '010106' },
  { kw: 'ERA2A', pages: 2, fallbackCat: '010106' },
  { kw: 'ERA3A', pages: 3, fallbackCat: '010106' },
  { kw: 'ERA6A', pages: 2, fallbackCat: '010106' },
  { kw: 'AR02BTC', pages: 2, fallbackCat: '010106' },
  { kw: 'AR03BTC', pages: 3, fallbackCat: '010106' },
  { kw: 'AR05BTC', pages: 2, fallbackCat: '010106' },
  { kw: 'RG1608', pages: 2, fallbackCat: '010106' },
  { kw: 'RN73', pages: 2, fallbackCat: '010106' },
  // 4. 毫欧合金采样 / 车规 / 抗浪涌 / 高压 / 排阻 / NTC / 电位器
  { kw: 'RL0603', pages: 2, fallbackCat: '010120' },
  { kw: 'RL0805', pages: 2, fallbackCat: '010120' },
  { kw: 'RL1206', pages: 3, fallbackCat: '010120' },
  { kw: 'RL2512', pages: 3, fallbackCat: '010120' },
  { kw: 'LR1206', pages: 2, fallbackCat: '010120' },
  { kw: 'LR2512', pages: 3, fallbackCat: '010120' },
  { kw: 'WSL1206', pages: 2, fallbackCat: '010120' },
  { kw: 'WSL2512', pages: 2, fallbackCat: '010120' },
  { kw: 'CS1206', pages: 2, fallbackCat: '010120' },
  { kw: 'CS2512', pages: 2, fallbackCat: '010120' },
  { kw: 'STE2512', pages: 2, fallbackCat: '010120' },
  { kw: 'AC0402FR', pages: 2, fallbackCat: '010106' },
  { kw: 'AC0603FR', pages: 2, fallbackCat: '010106' },
  { kw: 'ESR03', pages: 2, fallbackCat: '010106' },
  { kw: 'RVC0603', pages: 2, fallbackCat: '010106' },
  { kw: '4D02WG', pages: 2, fallbackCat: '010103' },
  { kw: '4D03WG', pages: 2, fallbackCat: '010103' },
  { kw: 'YC124', pages: 2, fallbackCat: '010103' },
  { kw: 'YC164', pages: 2, fallbackCat: '010103' },
  { kw: 'NCP15', pages: 2, fallbackCat: '013625' },
  { kw: 'NCP18', pages: 2, fallbackCat: '013625' },
  { kw: 'SDNT1005', pages: 2, fallbackCat: '013625' },
  { kw: 'SDNT1608', pages: 2, fallbackCat: '013625' },
  { kw: '3296W', pages: 2, fallbackCat: '010109' },
  { kw: 'TC33X', pages: 2, fallbackCat: '010109' },
  // 5. MLCC 陶瓷电容系列（三星/村田/国巨/TDK/太阳诱电/三环/风华 × 0201~1210 + 高压 + 车规 + 射频）
  { kw: 'CL03A', pages: 3, fallbackCat: '010201' },
  { kw: 'CL03B', pages: 3, fallbackCat: '010201' },
  { kw: 'CL03C', pages: 3, fallbackCat: '010201' },
  { kw: 'GRM033', pages: 4, fallbackCat: '010201' },
  { kw: 'CC0201', pages: 3, fallbackCat: '010201' },
  { kw: 'CL05B', pages: 4, fallbackCat: '010201' },
  { kw: 'CL05C', pages: 4, fallbackCat: '010201' },
  { kw: 'CL05A', pages: 3, fallbackCat: '010201' },
  { kw: 'CL10B', pages: 4, fallbackCat: '010201' },
  { kw: 'CL10C', pages: 3, fallbackCat: '010201' },
  { kw: 'CL10A', pages: 3, fallbackCat: '010201' },
  { kw: 'CL21B', pages: 4, fallbackCat: '010201' },
  { kw: 'CL21C', pages: 3, fallbackCat: '010201' },
  { kw: 'CL21A', pages: 3, fallbackCat: '010201' },
  { kw: 'CL31B', pages: 4, fallbackCat: '010201' },
  { kw: 'CL31A', pages: 3, fallbackCat: '010201' },
  { kw: 'CL32B', pages: 3, fallbackCat: '010201' },
  { kw: 'CL32A', pages: 2, fallbackCat: '010201' },
  { kw: 'GRM155', pages: 5, fallbackCat: '010201' },
  { kw: 'GRM188', pages: 5, fallbackCat: '010201' },
  { kw: 'GRM21B', pages: 4, fallbackCat: '010201' },
  { kw: 'GRM31C', pages: 4, fallbackCat: '010201' },
  { kw: 'GRM32E', pages: 3, fallbackCat: '010201' },
  { kw: 'GCM155', pages: 3, fallbackCat: '010201' },
  { kw: 'GCM188', pages: 3, fallbackCat: '010201' },
  { kw: 'GJM155', pages: 3, fallbackCat: '010201' },
  { kw: 'CC0402', pages: 4, fallbackCat: '010201' },
  { kw: 'CC0603', pages: 4, fallbackCat: '010201' },
  { kw: 'CC0805', pages: 4, fallbackCat: '010201' },
  { kw: 'CC1206', pages: 4, fallbackCat: '010201' },
  { kw: 'AC0603KR', pages: 2, fallbackCat: '010201' },
  { kw: 'C1005X', pages: 3, fallbackCat: '010201' },
  { kw: 'C1608X', pages: 3, fallbackCat: '010201' },
  { kw: 'C2012X', pages: 3, fallbackCat: '010201' },
  { kw: 'C3216X', pages: 3, fallbackCat: '010201' },
  { kw: 'CGA3', pages: 3, fallbackCat: '010201' },
  { kw: 'CGA4', pages: 2, fallbackCat: '010201' },
  { kw: 'TCC0402', pages: 3, fallbackCat: '010201' },
  { kw: 'TCC0603', pages: 3, fallbackCat: '010201' },
  { kw: 'TCC0805', pages: 3, fallbackCat: '010201' },
  { kw: 'TCC1206', pages: 3, fallbackCat: '010201' },
  { kw: '1206 1kV 贴片电容', pages: 2, fallbackCat: '010201' },
  { kw: '1206 2kV 贴片电容', pages: 2, fallbackCat: '010201' },
  { kw: '1210 100V 贴片电容', pages: 2, fallbackCat: '010201' },
  // 6. 铝电解 / 固态聚合物 / 钽 / 薄膜 / 安规 / 超级电容
  { kw: 'RVT 贴片铝电解', pages: 4, fallbackCat: '010204' },
  { kw: '贴片铝电解电容', pages: 5, fallbackCat: '010204' },
  { kw: '直插铝电解电容', pages: 5, fallbackCat: '010203' },
  { kw: 'EEEFK', pages: 2, fallbackCat: '010204' },
  { kw: '固态电解电容', pages: 4, fallbackCat: '010216' },
  { kw: 'ECAS', pages: 2, fallbackCat: '010216' },
  { kw: 'SVPF', pages: 2, fallbackCat: '010216' },
  { kw: 'SEPC', pages: 2, fallbackCat: '010216' },
  { kw: 'TAJA', pages: 3, fallbackCat: '010202' },
  { kw: 'TAJB', pages: 3, fallbackCat: '010202' },
  { kw: 'TAJC', pages: 2, fallbackCat: '010202' },
  { kw: 'TPSB', pages: 2, fallbackCat: '010202' },
  { kw: 'T491', pages: 3, fallbackCat: '010202' },
  { kw: 'CBB22', pages: 3, fallbackCat: '010214' },
  { kw: 'MKP62', pages: 2, fallbackCat: '010209' },
  { kw: '安规电容 X2', pages: 3, fallbackCat: '010209' },
  { kw: '安规电容 Y2', pages: 2, fallbackCat: '010209' },
  { kw: '超级电容 法拉电容', pages: 3, fallbackCat: '010212' },
  // 7. 高频射频 / 功率 / 一体成型电感 & 磁珠共模
  { kw: '1210POC', pages: 2, fallbackCat: '010302' },
  { kw: '0402CS', pages: 3, fallbackCat: '010302' },
  { kw: '0603CS', pages: 3, fallbackCat: '010302' },
  { kw: 'LQW15AN', pages: 4, fallbackCat: '010302' },
  { kw: 'LQW18AN', pages: 3, fallbackCat: '010302' },
  { kw: 'LQG15HS', pages: 3, fallbackCat: '010302' },
  { kw: 'LQG15HN', pages: 3, fallbackCat: '010302' },
  { kw: 'LQM18FN', pages: 2, fallbackCat: '010302' },
  { kw: 'LQH32', pages: 2, fallbackCat: '010305' },
  { kw: 'DFE2520', pages: 2, fallbackCat: '010324' },
  { kw: 'SDCL0603', pages: 3, fallbackCat: '010302' },
  { kw: 'SDCL1005', pages: 3, fallbackCat: '010302' },
  { kw: 'MLG0603', pages: 3, fallbackCat: '010302' },
  { kw: 'MLG1005', pages: 3, fallbackCat: '010302' },
  { kw: 'VHF100505', pages: 2, fallbackCat: '010302' },
  { kw: 'SWPA2520S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA3015S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA4018S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA4020S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA5040S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA6045S', pages: 3, fallbackCat: '010305' },
  { kw: 'SWPA8040S', pages: 3, fallbackCat: '010305' },
  { kw: 'WPN2520', pages: 2, fallbackCat: '010305' },
  { kw: 'MWSA0402', pages: 3, fallbackCat: '010324' },
  { kw: 'MWSA0503', pages: 3, fallbackCat: '010324' },
  { kw: 'MWSA0603', pages: 3, fallbackCat: '010324' },
  { kw: 'MWSA1004', pages: 3, fallbackCat: '010324' },
  { kw: 'FXL0420', pages: 3, fallbackCat: '010324' },
  { kw: 'FXL0530', pages: 3, fallbackCat: '010324' },
  { kw: 'FXL0630', pages: 3, fallbackCat: '010324' },
  { kw: 'FNR3015S', pages: 2, fallbackCat: '010305' },
  { kw: 'FNR4030S', pages: 3, fallbackCat: '010305' },
  { kw: 'FNR6045S', pages: 3, fallbackCat: '010305' },
  { kw: 'NR3015', pages: 3, fallbackCat: '010305' },
  { kw: 'NR4018', pages: 2, fallbackCat: '010305' },
  { kw: 'NR6045', pages: 2, fallbackCat: '010305' },
  { kw: 'VLS2520', pages: 2, fallbackCat: '010305' },
  { kw: 'SLF7045', pages: 2, fallbackCat: '010305' },
  { kw: 'IHLP2525', pages: 3, fallbackCat: '010324' },
  { kw: 'IHLP4040', pages: 2, fallbackCat: '010324' },
  { kw: 'XAL4020', pages: 3, fallbackCat: '010324' },
  { kw: 'XAL5030', pages: 2, fallbackCat: '010324' },
  { kw: 'CDRH5D28', pages: 2, fallbackCat: '010305' },
  { kw: 'CDRH127', pages: 3, fallbackCat: '010305' },
  { kw: 'BLM03', pages: 2, fallbackCat: '01171512' },
  { kw: 'BLM15', pages: 3, fallbackCat: '01171512' },
  { kw: 'BLM18', pages: 3, fallbackCat: '01171512' },
  { kw: 'BLM21', pages: 2, fallbackCat: '01171512' },
  { kw: 'MPZ1608', pages: 2, fallbackCat: '01171512' },
  { kw: 'GZ1608', pages: 2, fallbackCat: '01171512' },
  { kw: 'UPZ1608', pages: 3, fallbackCat: '01171512' },
  { kw: 'DLW21SN', pages: 3, fallbackCat: '010315' },
  { kw: 'DLW31SN', pages: 2, fallbackCat: '010315' },
  { kw: 'ACM2012', pages: 2, fallbackCat: '010315' },
  { kw: 'ACM4520', pages: 2, fallbackCat: '010315' },
];

function parseArgs(argv) {
  const args = {
    dbPath: path.join(repoRoot, 'data', 'memory', 'parts-memory.db'),
    concurrency: 2,
    delayMs: 360,
    gapLimit: 1200,
    maxNew: 20000,
    skipGaps: false,
    noPack: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db' && argv[i + 1]) args.dbPath = path.resolve(argv[++i]);
    else if (a === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Math.min(4, Number(argv[++i]) || 2));
    else if (a === '--delay-ms' && argv[i + 1]) args.delayMs = Math.max(180, Number(argv[++i]) || 360);
    else if (a === '--gap-limit' && argv[i + 1]) args.gapLimit = Math.max(0, Number(argv[++i]) || 1200);
    else if (a === '--max-new' && argv[i + 1]) args.maxNew = Math.max(100, Number(argv[++i]) || 20000);
    else if (a === '--skip-gaps') args.skipGaps = true;
    else if (a === '--no-pack') args.noPack = true;
  }
  return args;
}

const META_SKIP_KEYS = new Set([
  'Supplier Part',
  'Manufacturer',
  'Manufacturer Part',
  'Supplier Footprint',
  'JLCPCB Part Class',
  'Datasheet',
  'Supplier',
  'Add into BOM',
  'Convert to PCB',
  'Symbol',
  'Designator',
  'Footprint',
  '3D Model',
  '3D Model Title',
  '3D Model Transform',
  'Name',
  'LCSC Part Name',
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function formatOhmQuery(ohm) {
  if (ohm === 0) return '0R';
  if (ohm >= 1e6) return `${Number((ohm / 1e6).toPrecision(3))}M`;
  if (ohm >= 1e3) return `${Number((ohm / 1e3).toPrecision(3))}k`;
  return `${Number(ohm.toPrecision(3))}R`;
}

function resolvePartsTableNames(db) {
  const tbls = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('parts','parts_attrs','lcsc_parts','lcsc_attrs')")
      .all()
      .map((r) => String(r.name)),
  );
  return {
    parts: tbls.has('parts') ? 'parts' : 'lcsc_parts',
    attrs: tbls.has('parts_attrs') ? 'parts_attrs' : 'lcsc_attrs',
  };
}

function buildCatalogNameMap(dbPath) {
  const map = new Map(Object.entries(FALLBACK_CATALOG_CODES));
  if (fs.existsSync(dbPath)) {
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const { parts } = resolvePartsTableNames(ro);
      const rows = ro
        .prepare(`SELECT catalog_name, catalog_code, COUNT(*) AS c FROM ${parts} WHERE catalog_name <> '' AND catalog_code <> '' GROUP BY catalog_name, catalog_code ORDER BY c DESC`)
        .all();
      for (const r of rows) {
        if (!map.has(String(r.catalog_name))) {
          map.set(String(r.catalog_name), String(r.catalog_code));
        }
      }
    } finally {
      ro.close();
    }
  }
  return map;
}

function mapProLcedaItemToOfficialPart(raw, catalogNameMap, fallbackCat) {
  const code = String(raw.code ?? raw.number ?? '').trim().toUpperCase();
  if (!LCSC_RE.test(code) || PSEUDO_C99_RE.test(code)) return null;

  const stock = Number(raw.stockNumber ?? 0);
  if (!Number.isFinite(stock) || stock <= 0) return null;

  const model = String(raw.model ?? '').trim();
  if (!model) return null;

  const catName = String(raw.catalogName ?? '').trim();
  const catCode = catalogNameMap.get(catName) || fallbackCat || '';
  if (!catCode) return null;

  const devAttrs =
    raw.device_info && typeof raw.device_info === 'object' && raw.device_info.attributes && typeof raw.device_info.attributes === 'object'
      ? raw.device_info.attributes
      : {};
  const partClass = String(raw['JLCPCB Part Class'] ?? devAttrs['JLCPCB Part Class'] ?? '').toLowerCase();
  const libraryType = partClass.includes('basic') || partClass.includes('基础')
    ? 'basic'
    : partClass.includes('prefer') || partClass.includes('优选')
      ? 'preferred'
      : 'extended';

  const pkg = String(raw.standard ?? devAttrs['Supplier Footprint'] ?? '').trim();
  const partName = String(devAttrs['LCSC Part Name'] ?? '').trim();
  const brand = String(raw.brandName ?? devAttrs['Manufacturer'] ?? '').trim();
  const itemId = Number(raw.id ?? 0);
  const priceList = Array.isArray(raw.priceList) ? raw.priceList : [];
  const unitPrice = priceList.length > 0 && Number(priceList[0]?.price) > 0 ? Number(priceList[0].price) : undefined;

  const attrs = [];
  let hasCoreVal = false;
  for (const [k, v] of Object.entries(devAttrs)) {
    if (META_SKIP_KEYS.has(k)) continue;
    const val = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
    if (!val || val === '-' || val === '--') continue;
    let paramName = k;
    let paramCode = k;
    if (k === 'Value') {
      if (catCode.startsWith('0101')) {
        paramCode = 'param_10835_n';
        paramName = '阻值';
        hasCoreVal = true;
      } else if (catCode.startsWith('0102')) {
        paramCode = 'param_10951_n';
        paramName = '容值';
        hasCoreVal = true;
      } else if (catCode.startsWith('0103')) {
        paramCode = 'inductance';
        paramName = '电感值';
        hasCoreVal = true;
      }
    }
    attrs.push({ code: paramCode, name: paramName, value: val });
  }

  // 若电感/电容/电阻缺少显式 Value，从 LCSC Part Name 中提取标称主值与精度
  if (!hasCoreVal && partName) {
    if (catCode.startsWith('0103')) {
      const m = /(\d+(?:\.\d+)?)\s*(nH|uH|µH|mH)\b/i.exec(partName);
      if (m) attrs.push({ code: 'inductance', name: '电感值', value: `${m[1]}${m[2].replace('µ', 'u')}` });
    } else if (catCode.startsWith('0102')) {
      const m = /(\d+(?:\.\d+)?)\s*(pF|nF|uF|µF|mF)\b/i.exec(partName);
      if (m) attrs.push({ code: 'param_10951_n', name: '容值', value: `${m[1]}${m[2].replace('µ', 'u')}` });
    } else if (catCode.startsWith('0101')) {
      const m = /(\d+(?:\.\d+)?)\s*(mΩ|kΩ|MΩ|Ω)/i.exec(partName);
      if (m) attrs.push({ code: 'param_10835_n', name: '阻值', value: `${m[1]}${m[2]}` });
    }
    const tol = /(±\d+(?:\.\d+)?%)/.exec(partName);
    if (tol && !attrs.some((a) => /tolerance|精度/i.test(a.name))) {
      attrs.push({ code: 'param_10952_s', name: '精度', value: tol[1] });
    }
  }

  const rawPdf = typeof raw.pdfFileUrl === 'string' ? raw.pdfFileUrl.trim() : '';
  const datasheetUrl = rawPdf
    ? /^https?:\/\//i.test(rawPdf)
      ? rawPdf
      : `https://atta.szlcsc.com${rawPdf.startsWith('/') ? '' : '/'}${rawPdf}`
    : '';

  return {
    part: {
      lcscId: code,
      itemId: Number.isFinite(itemId) && itemId > 0 ? itemId : null,
      catalogCode: catCode,
      catalogName: catName,
      catalogNameEn: '',
      productModel: model,
      brand,
      package: pkg,
      stock,
      unitPrice: unitPrice ?? null,
      description: [brand, catName, model, pkg, partName].filter(Boolean).join(' '),
      featureBullets: partName ? [partName] : [],
      datasheetUrl,
      attrs,
      source: 'pro_lceda_passive_harvest',
      fetchedAt: Date.now(),
    },
    extra: {
      library_type: libraryType,
      unit_price: unitPrice,
      package: pkg,
    },
  };
}

let rateLimitHits = 0;
let tripped = false;

async function fetchProLcedaPage(keyword, currPage, pageSize = 30) {
  if (tripped) return { list: [], total: 0 };
  const url = `https://pro.lceda.cn/api/eda/product/search?keyword=${encodeURIComponent(keyword)}&pageSize=${pageSize}&currPage=${currPage}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': BROWSER_UA,
          Referer: 'https://pro.lceda.cn/',
          Accept: 'application/json,text/plain,*/*',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 403 || res.status === 405 || res.status === 429) {
        rateLimitHits += 1;
        if (rateLimitHits >= 5) {
          tripped = true;
          console.warn(`[passive-harvest] 触发风控熔断 (HTTP ${res.status} x ${rateLimitHits})，安全停机保存已有成果`);
          return { list: [], total: 0 };
        }
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        await sleep(800);
        continue;
      }
      const text = await res.text();
      if (!text.trim().startsWith('{')) {
        rateLimitHits += 1;
        if (rateLimitHits >= 5) {
          tripped = true;
          console.warn('[passive-harvest] 触发非 JSON 页面熔断，安全停机保存已有成果');
          return { list: [], total: 0 };
        }
        await sleep(1500);
        continue;
      }
      const json = JSON.parse(text);
      const list = Array.isArray(json?.result?.productList) ? json.result.productList : [];
      const total = Number(json?.result?.total ?? list.length);
      rateLimitHits = Math.max(0, rateLimitHits - 1);
      return { list, total };
    } catch {
      await sleep(700 * (attempt + 1));
    }
  }
  return { list: [], total: 0 };
}

async function main() {
  const args = parseArgs(process.argv);
  const catalogNameMap = buildCatalogNameMap(args.dbPath);
  const store = new catalogMod.LcscCatalogStore({ dbPath: args.dbPath });
  store.db.exec('PRAGMA busy_timeout = 15000;');
  const beforeStats = store.getStats();
  console.log(`[passive-harvest] 启动 | DB=${args.dbPath} | 初始料=${beforeStats.totalParts} | 初始系列=${beforeStats.totalSeries}`);

  // 一次性预加载已有 lcsc_id 集合，O(1) 统计新增数量
  const existingIds = new Set();
  {
    const roIds = new DatabaseSync(args.dbPath, { readOnly: true });
    const { parts } = resolvePartsTableNames(roIds);
    for (const r of roIds.prepare(`SELECT lcsc_id FROM ${parts}`).all()) {
      existingIds.add(String(r.lcsc_id));
    }
    roIds.close();
  }
  let upserted = 0;
  let newParts = 0;
  let requests = 0;
  const seenInRun = new Set();

  async function safeUpsert(part, extra) {
    for (let t = 0; t < 4; t += 1) {
      try {
        store.upsertOfficialPart(part, extra);
        return true;
      } catch (e) {
        if (String(e?.message || e).includes('locked') || String(e?.errstr || '').includes('locked')) {
          await sleep(300 * (t + 1));
          continue;
        }
        throw e;
      }
    }
    return false;
  }

  // Stage A: 系列翻页任务队列（自动断点跳过已充分覆盖的系列前缀，只跑剩余系列）
  const pageTasks = [];
  const skipSeriesPrefixCount = new Map();
  {
    const roCnt = new DatabaseSync(args.dbPath, { readOnly: true });
    const { parts } = resolvePartsTableNames(roCnt);
    for (const t of SERIES_TARGETS) {
      const prefix = t.kw.replace(/-07$|FR$|KR$|BTC$/i, '').toUpperCase();
      const row = roCnt
        .prepare(`SELECT COUNT(*) AS c FROM ${parts} WHERE UPPER(model) LIKE ?`)
        .get(`${prefix}%`);
      skipSeriesPrefixCount.set(t.kw, Number(row?.c ?? 0));
    }
    roCnt.close();
  }
  for (const t of SERIES_TARGETS) {
    const already = skipSeriesPrefixCount.get(t.kw) ?? 0;
    const expected = t.pages * 22;
    if (already >= expected) {
      continue;
    }
    const startPage = Math.max(1, Math.floor(already / 30) + 1);
    for (let p = startPage; p <= t.pages; p += 1) {
      pageTasks.push({ kw: t.kw, page: p, fallbackCat: t.fallbackCat, maxPages: t.pages });
    }
  }
  console.log(`[Stage A 断点续采] 剩余待翻页任务: ${pageTasks.length} 页`);
  const exhaustedKw = new Set();
  const t0 = Date.now();
  let taskIdx = 0;

  async function worker() {
    while (taskIdx < pageTasks.length && !tripped && newParts < args.maxNew) {
      const idx = taskIdx++;
      const task = pageTasks[idx];
      if (exhaustedKw.has(task.kw)) continue;
      requests += 1;
      const { list, total } = await fetchProLcedaPage(task.kw, task.page, 30);
      if (list.length < 30 || task.page * 30 >= total) {
        exhaustedKw.add(task.kw);
      }
      for (const raw of list) {
        if (newParts >= args.maxNew) break;
        const mapped = mapProLcedaItemToOfficialPart(raw, catalogNameMap, task.fallbackCat);
        if (!mapped) continue;
        if (seenInRun.has(mapped.part.lcscId)) continue;
        seenInRun.add(mapped.part.lcscId);
        const existed = existingIds.has(mapped.part.lcscId);
        if (existed) {
          if (mapped.extra.library_type === 'basic' || mapped.extra.library_type === 'preferred') {
            try {
              store.db
                .prepare("UPDATE parts SET library_type = ? WHERE lcsc_id = ? AND library_type IN ('unknown', 'extended')")
                .run(mapped.extra.library_type, mapped.part.lcscId);
            } catch {
              // ignore
            }
          }
          continue;
        }
        await safeUpsert(mapped.part, mapped.extra);
        existingIds.add(mapped.part.lcscId);
        upserted += 1;
        newParts += 1;
      }
      if (requests % 25 === 0) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[Stage A] 请求 ${requests}/${pageTasks.length} | 新增=${newParts}/${args.maxNew} | 更新=${upserted} | ${sec}s`);
      }
      await sleep(args.delayMs);
    }
  }

  await Promise.all(Array.from({ length: args.concurrency }, () => worker()));
  console.log(`[Stage A 完成] 请求=${requests} | 新增=${newParts} | 写入=${upserted} | 耗时=${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // Stage B: 扫描 0402/0603/0805/1206 在 E96 + 0201/2512 在 E24 阻值的覆盖率并精准补缺
  if (!args.skipGaps && !tripped && args.gapLimit > 0 && newParts < args.maxNew) {
    const E24_BASE = [1.0, 1.1, 1.2, 1.3, 1.5, 1.6, 1.8, 2.0, 2.2, 2.4, 2.7, 3.0, 3.3, 3.6, 3.9, 4.3, 4.7, 5.1, 5.6, 6.2, 6.8, 7.5, 8.2, 9.1];
    const pkgs = ['0402', '0603', '0805', '1206', '0201', '2512'];
    const decades = [10, 100, 1000, 10000, 100000];
    const targetE96Ohms = [0, 1, 1.5, 2.2, 3.3, 4.7, 5.1, 6.8, 7.5, 8.2, 1e6];
    for (const d of decades) {
      for (const b of E96_BASE) targetE96Ohms.push(Number((b * d).toPrecision(3)));
    }
    const targetE24Ohms = [0, 1, 2.2, 4.7, 1e6];
    for (const d of decades) {
      for (const b of E24_BASE) targetE24Ohms.push(Number((b * d).toPrecision(2)));
    }
    // 查询现有各封装已覆盖阻值
    const ro = new DatabaseSync(args.dbPath, { readOnly: true });
    const { parts, attrs } = resolvePartsTableNames(ro);
    const existingByPkg = new Map();
    for (const pkg of pkgs) {
      const rows = ro
        .prepare(
          `SELECT DISTINCT a.value_min AS v
           FROM ${parts} p
           JOIN ${attrs} a ON a.lcsc_id = p.lcsc_id
           WHERE p.catalog_code = '010106' AND p.package = ? AND a.canonical_key = 'resistance' AND a.value_min IS NOT NULL`,
        )
        .all(pkg);
      existingByPkg.set(pkg, rows.map((r) => Number(r.v)));
    }
    ro.close();

    const gaps = [];
    for (const pkg of pkgs) {
      const targets = pkg === '0201' || pkg === '2512' ? targetE24Ohms : targetE96Ohms;
      const have = existingByPkg.get(pkg) || [];
      let covered = 0;
      for (const ohm of targets) {
        const hit = have.some((v) =>
          ohm === 0 ? v === 0 : Math.abs(v - ohm) <= Math.max(1e-6, ohm * 0.012),
        );
        if (hit) {
          covered += 1;
        } else {
          gaps.push({ pkg, ohm, label: formatOhmQuery(ohm) });
        }
      }
      console.log(`[${pkg === '0201' || pkg === '2512' ? 'E24' : 'E96'} 检查] ${pkg}: 已覆盖 ${covered}/${targets.length} (${((covered / targets.length) * 100).toFixed(1)}%)`);
    }

    const toFill = gaps.slice(0, args.gapLimit);
    console.log(`[Stage B] 待补阻值缺口: ${toFill.length}/${gaps.length} 个`);
    let gapIdx = 0;
    let gapAdded = 0;
    async function gapWorker() {
      while (gapIdx < toFill.length && !tripped && newParts < args.maxNew) {
        const g = toFill[gapIdx++];
        const { list } = await fetchProLcedaPage(`${g.label} ${g.pkg} 1% 贴片电阻`, 1, 5);
        for (const raw of list.slice(0, 2)) {
          const mapped = mapProLcedaItemToOfficialPart(raw, catalogNameMap, '010106');
          if (!mapped) continue;
          if (mapped.part.package.toUpperCase() !== g.pkg) continue;
          const existed = existingIds.has(mapped.part.lcscId);
          if (existed) continue;
          await safeUpsert(mapped.part, mapped.extra);
          existingIds.add(mapped.part.lcscId);
          newParts += 1;
          gapAdded += 1;
          break;
        }
        if (gapIdx % 40 === 0 || gapIdx === toFill.length) {
          console.log(`[Stage B] 进度 ${gapIdx}/${toFill.length} | 补齐=${gapAdded}`);
        }
        await sleep(args.delayMs);
      }
    }
    await Promise.all(Array.from({ length: args.concurrency }, () => gapWorker()));
  }

  // Stage C: 重建全量有源 + 无源系列并检查最终覆盖率
  console.log('[Stage C] 正在重建全量有源 + 无源系列索引 (rebuildSeriesIndex)...');
  const rebuilt = store.rebuildSeriesIndex();
  const afterStats = store.getStats();
  store.close();

  // 收敛单文件（DELETE + VACUUM，除非 --no-pack）
  if (!args.noPack) {
    const packDb = new DatabaseSync(args.dbPath);
    try {
      packDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      packDb.exec('PRAGMA journal_mode = DELETE;');
      packDb.exec('VACUUM;');
    } finally {
      packDb.close();
    }
  }

  const sizeMB = (fs.statSync(args.dbPath).size / 1024 / 1024).toFixed(2);
  console.log(
    `[passive-harvest 完成] 总料 ${beforeStats.totalParts} -> ${afterStats.totalParts} (+${afterStats.totalParts - beforeStats.totalParts}) | 系列 ${beforeStats.totalSeries} -> ${afterStats.totalSeries} (含无源家族 ${rebuilt.passiveSeries} 个) | DB=${sizeMB} MB`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
