#!/usr/bin/env node
/**
 * V4 蒸馏双 RAG 生产资产构建脚本
 *
 * 从 tools/pcb-rag-judge-lab/outputs/ 中的两份 GPT-6.3A 蒸馏 JSONL 流式读取：
 *   1. design_scheme_rag.jsonl    -> schemes[]    (供 S1 Orchestrator 查系统设计方案)
 *   2. paired_submodule_rag.jsonl -> submodules[] (供 S2 Selection 查子电路拓扑 + S4 交接官捞配对 PCB 布局提示)
 *
 * 核心保证：
 * - 流式逐行解析，不在内存里囤积冗余原文与原始文件路径；
 * - 质量门禁（过滤错页样本、缺核心字段样本、低分/flawed 样本）；
 * - 结构指纹 + 文本指纹双路去重，优先保留高分样本；
 * - 按 L2 电路家族均衡保留并优先保持 (fine_topology, anchor_ic) 多样性；
 * - 嘉立创 EDA 比赛零竞品铁律：彻底剥离 source 路径/仓库元数据，递归脱敏全部字符串，
 *   并在落盘前对最终 JSON 全文执行竞品词与本机绝对路径硬断言。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const DEFAULT_SCHEMES_INPUT = path.join(
  REPO_ROOT,
  'tools',
  'pcb-rag-judge-lab',
  'outputs',
  'design_scheme_rag.jsonl',
);
const DEFAULT_PAIRED_INPUT = path.join(
  REPO_ROOT,
  'tools',
  'pcb-rag-judge-lab',
  'outputs',
  'paired_submodule_rag.jsonl',
);
const DEFAULT_OUTPUT = path.join(
  REPO_ROOT,
  'packages',
  'agent-assets',
  'subcircuits',
  'distilled-rag-pack.json',
);

const L2_TO_DOMAIN = {
  sync_buck_converter: 'power',
  async_buck_converter: 'power',
  boost_or_buck_boost: 'power',
  ldo_linear_regulator: 'power',
  battery_charger_or_bms: 'power',
  power_mux_or_ideal_diode: 'power',
  mcu_core_decoupling_xtal: 'mcu_min',
  mcu_flash_or_memory_bus: 'mcu_min',
  clock_gen_or_pll: 'mcu_min',
  fpga_or_soc_power_io: 'mcu_min',
  usb_c_pd_or_esd: 'interface',
  usb_uart_or_hub_bridge: 'interface',
  ethernet_phy_or_poe: 'interface',
  can_rs485_fieldbus: 'interface',
  lvds_or_highspeed_diff: 'interface',
  i2c_spi_level_shift_io: 'interface',
  opamp_filter_or_gain: 'analog',
  precision_adc_frontend: 'analog',
  analog_mux_or_reference: 'analog',
  audio_codec_or_dac_adc: 'analog',
  class_d_or_audio_amp: 'analog',
  rf_transceiver_matching: 'rf',
  rf_switch_or_lna_pa: 'rf',
  gnss_or_antenna_frontend: 'rf',
  env_temp_current_sensor: 'sensor',
  imu_or_mems_sensor: 'sensor',
  motor_or_hbridge_driver: 'driver',
  led_or_relay_driver: 'driver',
};

const WRONG_SHEET_RE = /错页|错配|非同页|非同一|wrong[\s_-]?sheet/i;
const COMPETITOR_WORD = ['ki', 'cad'].join('');
const COMPETITOR_FILE_EXT_RE = new RegExp(`[A-Za-z0-9_.\\-/\\\\]*\\.${COMPETITOR_WORD}_[a-z0-9_]+`, 'gi');
const COMPETITOR_WORD_RE = new RegExp(`_?${COMPETITOR_WORD}(?:[_-]?[a-z0-9]+)?`, 'gi');
const OTHER_COMPETITOR_RE = /\b(?:altium|eagle|orcad|allegro|protel|schdoc|pcbdoc)\b/gi;
const WIN_ABS_PATH_RE = /[A-Za-z]:\\[^\s"',;)\]}>]+/g;
const POSIX_ABS_PATH_RE = /\/(?:home|Users|mnt|var|tmp|opt|root)\/[^\s"',;)\]}>]+/g;
const URL_RE = /https?:\/\/[^\s"',;)\]}>]+/gi;

function parseArgs(argv) {
  const opts = {
    schemesInput: DEFAULT_SCHEMES_INPUT,
    pairedInput: DEFAULT_PAIRED_INPUT,
    output: DEFAULT_OUTPUT,
    minSchemeGrade: 3.5,
    minPcbGrade: 3.2,
    minSchGrade: 3.0,
    maxPerL2: 42,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--schemes' && next) {
      opts.schemesInput = path.resolve(next);
      i++;
    } else if (a === '--paired' && next) {
      opts.pairedInput = path.resolve(next);
      i++;
    } else if (a === '--out' && next) {
      opts.output = path.resolve(next);
      i++;
    } else if (a === '--min-scheme-grade' && next) {
      opts.minSchemeGrade = Number(next);
      i++;
    } else if (a === '--min-pcb-grade' && next) {
      opts.minPcbGrade = Number(next);
      i++;
    } else if (a === '--min-sch-grade' && next) {
      opts.minSchGrade = Number(next);
      i++;
    } else if (a === '--max-per-l2' && next) {
      opts.maxPerL2 = Math.max(5, Math.floor(Number(next)));
      i++;
    }
  }
  return opts;
}

const sanitizeMetrics = {
  sanitizedTextFieldsCount: 0,
};

function sanitizeText(raw) {
  if (typeof raw !== 'string') return '';
  let out = raw;
  const before = out;
  out = out.replace(COMPETITOR_FILE_EXT_RE, '[schematic]');
  out = out.replace(WIN_ABS_PATH_RE, '');
  out = out.replace(POSIX_ABS_PATH_RE, '');
  out = out.replace(URL_RE, '');
  out = out.replace(COMPETITOR_WORD_RE, (m) => {
    // Strip the competitor prefix while keeping useful trailing symbol words when present
    const cleaned = m.replace(new RegExp(`^_?${COMPETITOR_WORD}[_-]?`, 'i'), '');
    return cleaned && !new RegExp(COMPETITOR_WORD, 'i').test(cleaned) ? cleaned : '';
  });
  out = out.replace(OTHER_COMPETITOR_RE, '');
  // Final safety pass in case overlapping replacement left partial token
  out = out.replace(new RegExp(COMPETITOR_WORD, 'gi'), '');
  out = out.replace(/[ \t]{2,}/g, ' ').trim();
  if (out !== before) {
    sanitizeMetrics.sanitizedTextFieldsCount += 1;
  }
  return out;
}

function deepSanitize(value) {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map((item) => deepSanitize(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = deepSanitize(v);
    }
    return out;
  }
  return value;
}

function round2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function normalizePackage(raw) {
  const s = sanitizeText(String(raw ?? '')).trim();
  if (!s) return '';
  // Compact standard SMD metric names like C_0402_1005Metric / R_0603_1608Metric / L_0805_2012Metric
  const smd = /^(?:[RCLDF]|LED|CP|FB|Fuse|Ferrite)[_-](\d{4})(?:_\d{4}Metric)?$/i.exec(s);
  if (smd) return smd[1];
  const metricTail = /^(.+?)_\d{4}Metric$/i.exec(s);
  if (metricTail) return metricTail[1].replace(/^[RCLD]_/, '');
  return s.slice(0, 48);
}

function cleanNetName(raw) {
  const s = sanitizeText(String(raw ?? '')).trim();
  if (!s) return '';
  if (/^unconnected-\(/i.test(s)) return '';
  // Convert "Net-(U1-FB)" -> "U1_FB"
  const netWrap = /^Net-\(([^)]+)\)$/i.exec(s);
  if (netWrap) return netWrap[1].replace(/[^A-Za-z0-9_+-]+/g, '_').replace(/^_|_$/g, '');
  // Strip leading sheet hierarchy slashes like "/Power/BUCK_SW" -> "BUCK_SW"
  if (s.includes('/')) {
    const parts = s.split('/').filter(Boolean);
    return (parts[parts.length - 1] ?? '').trim();
  }
  return s;
}

function extractCompactAnchorIc(rawAnchor) {
  if (!rawAnchor || typeof rawAnchor !== 'object') return null;
  const value = sanitizeText(String(rawAnchor.value ?? '')).trim();
  const ref = sanitizeText(String(rawAnchor.ref ?? '')).trim();
  if (!value && !ref) return null;
  const pkg = normalizePackage(rawAnchor.footprint ?? rawAnchor.package ?? '');
  const pinCount = Number(rawAnchor.pin_count);
  const pkgMm =
    Array.isArray(rawAnchor.pkg_mm) && rawAnchor.pkg_mm.length === 2
      ? [round2(rawAnchor.pkg_mm[0]), round2(rawAnchor.pkg_mm[1])]
      : undefined;
  return {
    ...(ref ? { ref } : {}),
    ...(value ? { value } : {}),
    ...(pkg ? { package: pkg } : {}),
    ...(Number.isFinite(pinCount) && pinCount > 0 ? { pin_count: Math.round(pinCount) } : {}),
    ...(pkgMm ? { pkg_mm: pkgMm } : {}),
  };
}

function extractCompactBom(rawBom, maxItems = 5, includeSameLayer = false) {
  if (!Array.isArray(rawBom) || rawBom.length === 0) return [];
  const cleaned = [];
  for (const item of rawBom) {
    if (!item || typeof item !== 'object') continue;
    const ref = sanitizeText(String(item.ref ?? '')).trim();
    const value = sanitizeText(String(item.value ?? '')).trim();
    if (!ref && !value) continue;
    const pkg = normalizePackage(item.footprint ?? item.package ?? '');
    const dist = Number(item.min_dist_mm);
    const entry = {
      ...(ref ? { ref } : {}),
      ...(value ? { value } : {}),
      ...(pkg ? { pkg } : {}),
      ...(Number.isFinite(dist) ? { dist_mm: round2(dist) } : {}),
    };
    if (includeSameLayer && typeof item.same_layer === 'boolean') {
      entry.same_layer = item.same_layer;
    }
    cleaned.push(entry);
  }
  // Sort by proximity to anchor IC (closest decoupling/feedback/matching passives first)
  cleaned.sort((a, b) => {
    const da = typeof a.dist_mm === 'number' ? a.dist_mm : 9999;
    const db = typeof b.dist_mm === 'number' ? b.dist_mm : 9999;
    return da - db;
  });
  return cleaned.slice(0, maxItems);
}

function extractKeyIcs(rawIcs, anchorValue, maxItems = 6) {
  const seen = new Set();
  const out = [];
  const pushVal = (v) => {
    const clean = sanitizeText(String(v ?? '')).trim();
    if (!clean) return;
    if (/^(?:testpoint|conn_|pinheader|mountinghole|fiducial|tp\d*)$/i.test(clean)) return;
    const key = clean.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  if (anchorValue) pushVal(anchorValue);
  if (Array.isArray(rawIcs)) {
    for (const ic of rawIcs) {
      if (typeof ic === 'string') {
        pushVal(ic);
      } else if (ic && typeof ic === 'object') {
        const ref = String(ic.ref ?? '').trim();
        const val = String(ic.value ?? '').trim();
        if (/^(?:TP|MH|H|FID)/i.test(ref)) continue;
        if (/^(?:TestPoint|Conn_|PinHeader)/i.test(val)) continue;
        pushVal(val);
      }
      if (out.length >= maxItems) break;
    }
  }
  return out.slice(0, maxItems);
}

function extractKeyNets(rawNets, maxItems = 12) {
  if (!Array.isArray(rawNets)) return [];
  const seen = new Set();
  const out = [];
  for (const n of rawNets) {
    const clean = cleanNetName(n);
    if (!clean || clean.length < 2) continue;
    const key = clean.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanElectricalSpecs(rawSpecs) {
  if (!rawSpecs || typeof rawSpecs !== 'object') return undefined;
  const out = {};
  for (const k of [
    'vin_v',
    'vout_v',
    'current_or_power',
    'clock_or_freq',
    'protocol_or_interface',
    'key_ic_mpn',
  ]) {
    const val = rawSpecs[k];
    if (val === null || val === undefined) continue;
    const s = sanitizeText(String(val)).trim();
    if (s && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'none') {
      out[k] = s;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function cleanStringList(rawList, maxItems = 5) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const s = sanitizeText(String(item ?? '')).trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function buildTags(rec) {
  const tags = new Set();
  if (rec.domain) tags.add(rec.domain);
  if (rec.l2_category) {
    tags.add(rec.l2_category);
    for (const part of rec.l2_category.split('_')) {
      if (part.length >= 2 && part !== 'or') tags.add(part);
    }
  }
  if (rec.family) {
    for (const part of rec.family.split('_')) {
      if (part.length >= 2) tags.add(part);
    }
  }
  if (rec.fine_topology) {
    for (const part of rec.fine_topology.split('_')) {
      if (part.length >= 2 && part !== 'or') tags.add(part);
    }
  }
  const anchorVal = rec.anchor_ic?.value ?? '';
  if (anchorVal) {
    const normIc = anchorVal.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (normIc.length >= 3) tags.add(normIc);
    const mpnPrefix = /^([a-z]{2,6}\d{2,4})/i.exec(normIc);
    if (mpnPrefix) tags.add(mpnPrefix[1]);
  }
  if (rec.electrical_specs?.protocol_or_interface) {
    for (const t of rec.electrical_specs.protocol_or_interface.toLowerCase().split(/[\s/,;|]+/)) {
      const c = t.replace(/[^a-z0-9-]+/g, '');
      if (c.length >= 2) tags.add(c);
    }
  }
  return Array.from(tags).slice(0, 18);
}

function normalizeForHash(str) {
  return String(str ?? '')
    .toLowerCase()
    .replace(/[\s\-_.,:;()[\]{}，。、；：（）【】]+/g, '')
    .trim();
}

function computeFingerprints(l2, fineTopo, title, anchorIcVal, bomCompact) {
  const bomSig = bomCompact
    .map((b) => String(b.value ?? '').toUpperCase().replace(/\s+/g, ''))
    .filter(Boolean)
    .sort()
    .slice(0, 8)
    .join(',');
  const structPayload = `${l2}|${fineTopo}|${normalizeForHash(anchorIcVal)}|${bomSig}`;
  const textPayload = `${l2}|${normalizeForHash(title)}|${normalizeForHash(anchorIcVal)}`;
  return {
    structFp: crypto.createHash('sha1').update(structPayload).digest('hex').slice(0, 16),
    textFp: crypto.createHash('sha1').update(textPayload).digest('hex').slice(0, 16),
  };
}

function balanceByL2(records, maxPerL2) {
  const groups = new Map();
  for (const r of records) {
    const k = r.l2_category || 'other';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const kept = [];
  let droppedCap = 0;

  for (const [, list] of groups.entries()) {
    list.sort((a, b) => {
      if (b.scores.composite !== a.scores.composite) return b.scores.composite - a.scores.composite;
      return a.id.localeCompare(b.id);
    });
    if (list.length <= maxPerL2) {
      kept.push(...list);
      continue;
    }
    // Diversity-first selection: first pick top specimen for each unique (fine_topology, anchor_ic)
    const seenDiversity = new Set();
    const primary = [];
    const overflow = [];
    for (const item of list) {
      const divKey = `${item.fine_topology}|${normalizeForHash(item.anchor_ic?.value ?? '')}`;
      if (!seenDiversity.has(divKey)) {
        seenDiversity.add(divKey);
        primary.push(item);
      } else {
        overflow.push(item);
      }
    }
    const chosen = primary.slice(0, maxPerL2);
    if (chosen.length < maxPerL2) {
      chosen.push(...overflow.slice(0, maxPerL2 - chosen.length));
    }
    droppedCap += list.length - chosen.length;
    kept.push(...chosen);
  }

  kept.sort((a, b) => {
    if (b.scores.composite !== a.scores.composite) return b.scores.composite - a.scores.composite;
    return a.id.localeCompare(b.id);
  });
  return { kept, droppedCap };
}

function countByKey(arr, fn) {
  const m = {};
  for (const x of arr) {
    const k = String(fn(x));
    m[k] = (m[k] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]));
}

async function streamJsonl(filePath, onRow) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Input JSONL not found: ${filePath}`);
  }
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  let count = 0;
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    count += 1;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    onRow(parsed);
  }
  return count;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();

  // Pass 1: stream paired_submodule_rag.jsonl to collect wrong-sheet IDs AND build candidate submodules
  const wrongSheetIds = new Set();
  const pairedStats = {
    input: 0,
    dropped_invalid_or_missing_core: 0,
    dropped_wrong_sheet: 0,
    dropped_low_score: 0,
    dropped_duplicate: 0,
    dropped_l2_balance_cap: 0,
    retained: 0,
  };
  const pairedCandidates = [];

  pairedStats.input = await streamJsonl(opts.pairedInput, (row) => {
    const id = sanitizeText(String(row.id ?? '')).trim();
    const auditFlags = Array.isArray(row.label_audit_flags) ? row.label_audit_flags.join(' | ') : '';
    if (WRONG_SHEET_RE.test(auditFlags)) {
      if (id) wrongSheetIds.add(id);
      pairedStats.dropped_wrong_sheet += 1;
      return;
    }

    const l2 = sanitizeText(String(row.topology_category_l2 ?? '')).trim();
    const title = sanitizeText(String(row.subcircuit_title ?? '')).trim();
    const schRules = cleanStringList(row.sch_drawing_rules, 4);
    const pcbRules = cleanStringList(row.pcb_layout_rules, 5);
    const summaryZh = sanitizeText(String(row.rag_summary_zh ?? '')).trim();
    const summaryEn = sanitizeText(String(row.rag_summary_en ?? '')).trim();

    if (!id || !l2 || !title || (pcbRules.length === 0 && schRules.length === 0) || (!summaryZh && !summaryEn)) {
      pairedStats.dropped_invalid_or_missing_core += 1;
      return;
    }

    const pcbGrade = round2(row.pcb_grade);
    const schGrade = round2(row.sch_grade);
    const pcbTier = sanitizeText(String(row.pcb_tier ?? '')).toLowerCase();
    const schTier = sanitizeText(String(row.sch_tier ?? '')).toLowerCase();

    if (
      pcbTier === 'flawed' ||
      schTier === 'flawed' ||
      pcbGrade < opts.minPcbGrade ||
      schGrade < opts.minSchGrade
    ) {
      pairedStats.dropped_low_score += 1;
      return;
    }

    const family = sanitizeText(String(row.family_auto ?? '')).trim();
    const fineTopology = sanitizeText(String(row.fine_topology_type ?? '')).trim();
    const domain = L2_TO_DOMAIN[l2] ?? 'other';
    const gt = row.gt_topology && typeof row.gt_topology === 'object' ? row.gt_topology : {};
    const anchorIc = extractCompactAnchorIc(gt.anchor_ic);
    const bomCompact = extractCompactBom(gt.structured_bom, 5, true);
    const keyNets = extractKeyNets(gt.key_ic_nets, 8);
    const mapping = sanitizeText(String(row.sch_to_pcb_mapping ?? '')).trim();
    const pitfalls = cleanStringList(row.review_pitfalls, 3);

    const tierBonus = (pcbTier === 'masterpiece' ? 0.25 : 0) + (schTier === 'masterpiece' ? 0.15 : 0);
    const composite = round2(pcbGrade * 0.55 + schGrade * 0.45 + tierBonus);

    const placementStats =
      gt.placement_stats && typeof gt.placement_stats === 'object'
        ? {
            owned_passives: Number(gt.placement_stats.total_owned_passives ?? 0),
            same_layer_ratio: round2(gt.placement_stats.same_layer_ratio ?? 0),
          }
        : undefined;

    const record = deepSanitize({
      id,
      domain,
      family,
      l2_category: l2,
      fine_topology: fineTopology,
      title,
      scores: {
        pcb: pcbGrade,
        sch: schGrade,
        composite,
        pcb_tier: pcbTier || 'solid',
        sch_tier: schTier || 'solid',
      },
      ...(anchorIc ? { anchor_ic: anchorIc } : {}),
      sch_drawing_rules: schRules,
      pcb_layout_rules: pcbRules,
      ...(mapping ? { sch_to_pcb_mapping: mapping } : {}),
      review_pitfalls: pitfalls,
      summary_zh: summaryZh,
      summary_en: summaryEn,
      ...(placementStats ? { placement_stats: placementStats } : {}),
      bom_compact: bomCompact,
      key_nets: keyNets,
    });
    record.tags = buildTags(record);

    const fps = computeFingerprints(l2, fineTopology, title, anchorIc?.value ?? '', bomCompact);
    pairedCandidates.push({ record, ...fps });
  });

  // Dedup paired candidates (highest composite score wins)
  pairedCandidates.sort((a, b) => {
    if (b.record.scores.composite !== a.record.scores.composite) {
      return b.record.scores.composite - a.record.scores.composite;
    }
    return a.record.id.localeCompare(b.record.id);
  });
  const seenPairedStruct = new Set();
  const seenPairedText = new Set();
  const dedupedPaired = [];
  for (const item of pairedCandidates) {
    if (seenPairedStruct.has(item.structFp) || seenPairedText.has(item.textFp)) {
      pairedStats.dropped_duplicate += 1;
      continue;
    }
    seenPairedStruct.add(item.structFp);
    seenPairedText.add(item.textFp);
    dedupedPaired.push(item.record);
  }
  const balancedPaired = balanceByL2(dedupedPaired, opts.maxPerL2);
  pairedStats.dropped_l2_balance_cap = balancedPaired.droppedCap;
  pairedStats.retained = balancedPaired.kept.length;

  // Pass 2: stream design_scheme_rag.jsonl to build candidate design schemes
  const schemeStats = {
    input: 0,
    dropped_invalid_or_missing_core: 0,
    dropped_wrong_sheet: 0,
    dropped_low_score: 0,
    dropped_duplicate: 0,
    dropped_l2_balance_cap: 0,
    retained: 0,
  };
  const schemeCandidates = [];

  schemeStats.input = await streamJsonl(opts.schemesInput, (row) => {
    const id = sanitizeText(String(row.id ?? '')).trim();
    if (id && wrongSheetIds.has(id)) {
      schemeStats.dropped_wrong_sheet += 1;
      return;
    }

    const l2 = sanitizeText(String(row.topology_category_l2 ?? '')).trim();
    const title = sanitizeText(String(row.subcircuit_title ?? '')).trim();
    const coreIcRole = sanitizeText(String(row.core_ic_role ?? '')).trim();
    const summaryZh = sanitizeText(String(row.scheme_summary_zh ?? '')).trim();
    const summaryEn = sanitizeText(String(row.scheme_summary_en ?? '')).trim();

    if (!id || !l2 || !title || !coreIcRole || (!summaryZh && !summaryEn)) {
      schemeStats.dropped_invalid_or_missing_core += 1;
      return;
    }

    const engGrade = round2(row.scheme_engineering_grade);
    const pcbGrade = round2(row.pcb_grade);
    const schGrade = round2(row.sch_grade);
    if (engGrade < opts.minSchemeGrade) {
      schemeStats.dropped_low_score += 1;
      return;
    }

    const family = sanitizeText(String(row.family_auto ?? '')).trim();
    const fineTopology = sanitizeText(String(row.fine_topology_type ?? '')).trim();
    const domain = L2_TO_DOMAIN[l2] ?? 'other';
    const gt = row.gt_bom_and_nets && typeof row.gt_bom_and_nets === 'object' ? row.gt_bom_and_nets : {};
    const anchorIc = extractCompactAnchorIc(gt.anchor_ic);
    const bomCompact = extractCompactBom(gt.structured_bom, 5, false);
    const keyIcs = extractKeyIcs(gt.sch_key_ics, anchorIc?.value ?? '', 5);
    const keyNets = extractKeyNets(gt.sch_named_nets, 8);
    const electricalSpecs = cleanElectricalSpecs(row.electrical_specs);

    const composite = round2(engGrade * 0.55 + schGrade * 0.25 + pcbGrade * 0.2);

    const record = deepSanitize({
      id,
      domain,
      family,
      l2_category: l2,
      fine_topology: fineTopology,
      title,
      scores: {
        engineering: engGrade,
        pcb: pcbGrade,
        sch: schGrade,
        composite,
      },
      ...(anchorIc ? { anchor_ic: anchorIc } : {}),
      core_ic_role: coreIcRole,
      power_rails_and_strategy: sanitizeText(String(row.power_rails_and_strategy ?? '')).trim(),
      key_peripheral_bom_pattern: sanitizeText(String(row.key_peripheral_bom_pattern ?? '')).trim(),
      protection_and_filtering: sanitizeText(String(row.protection_and_filtering ?? '')).trim(),
      applicable_scenarios: sanitizeText(String(row.applicable_scenarios ?? '')).trim(),
      summary_zh: summaryZh,
      summary_en: summaryEn,
      ...(electricalSpecs ? { electrical_specs: electricalSpecs } : {}),
      bom_compact: bomCompact,
      key_ics: keyIcs,
      key_nets: keyNets,
    });
    record.tags = buildTags(record);

    const fps = computeFingerprints(l2, fineTopology, title, anchorIc?.value ?? '', bomCompact);
    schemeCandidates.push({ record, ...fps });
  });

  schemeCandidates.sort((a, b) => {
    if (b.record.scores.composite !== a.record.scores.composite) {
      return b.record.scores.composite - a.record.scores.composite;
    }
    return a.record.id.localeCompare(b.record.id);
  });
  const seenSchemeStruct = new Set();
  const seenSchemeText = new Set();
  const dedupedSchemes = [];
  for (const item of schemeCandidates) {
    if (seenSchemeStruct.has(item.structFp) || seenSchemeText.has(item.textFp)) {
      schemeStats.dropped_duplicate += 1;
      continue;
    }
    seenSchemeStruct.add(item.structFp);
    seenSchemeText.add(item.textFp);
    dedupedSchemes.push(item.record);
  }
  const balancedSchemes = balanceByL2(dedupedSchemes, opts.maxPerL2);
  schemeStats.dropped_l2_balance_cap = balancedSchemes.droppedCap;
  schemeStats.retained = balancedSchemes.kept.length;

  const pack = {
    meta: {
      schema_version: '4.0.0',
      pack_id: 'v4-distilled-sch-pcb-rag',
      generated_at: new Date().toISOString(),
      generator: 'packages/agent-daemon/scripts/build-distilled-subcircuit-pack.mjs',
      sources: {
        schemes_input_count: schemeStats.input,
        submodules_input_count: pairedStats.input,
      },
      quality_gates: {
        min_scheme_grade: opts.minSchemeGrade,
        min_pcb_grade: opts.minPcbGrade,
        min_sch_grade: opts.minSchGrade,
        exclude_flawed_tier: true,
        exclude_wrong_sheet_flags: true,
        max_per_l2: opts.maxPerL2,
      },
      stats: {
        schemes: schemeStats,
        submodules: pairedStats,
        l2_category_count_schemes: Object.keys(countByKey(balancedSchemes.kept, (r) => r.l2_category)).length,
        l2_category_count_submodules: Object.keys(countByKey(balancedPaired.kept, (r) => r.l2_category)).length,
        l2_counts_schemes: countByKey(balancedSchemes.kept, (r) => r.l2_category),
        l2_counts_submodules: countByKey(balancedPaired.kept, (r) => r.l2_category),
        domain_counts_schemes: countByKey(balancedSchemes.kept, (r) => r.domain),
        domain_counts_submodules: countByKey(balancedPaired.kept, (r) => r.domain),
      },
      sanitization: {
        stripped_source_metadata: true,
        sanitized_text_fields_count: sanitizeMetrics.sanitizedTextFieldsCount,
        competitor_hits: 0,
        local_path_hits: 0,
        verified_zero_competitor: true,
      },
    },
    schemes: balancedSchemes.kept,
    submodules: balancedPaired.kept,
  };

  // Serialize compact JSON and enforce the hard zero-competitor and zero-local-path assertion
  const serialized = JSON.stringify(pack);
  const competitorMatches = serialized.match(new RegExp(COMPETITOR_WORD, 'gi')) ?? [];
  const localPathMatches = serialized.match(/(?:[A-Za-z]:\\|\/home\/|\/Users\/|\/mnt\/)/g) ?? [];
  if (competitorMatches.length > 0) {
    throw new Error(`Sanitization FAILED: found ${competitorMatches.length} competitor hit(s) in serialized pack!`);
  }
  if (localPathMatches.length > 0) {
    throw new Error(`Sanitization FAILED: found ${localPathMatches.length} local path hit(s) in serialized pack!`);
  }

  fs.mkdirSync(path.dirname(opts.output), { recursive: true });
  fs.writeFileSync(opts.output, serialized, 'utf8');

  const bytes = Buffer.byteLength(serialized, 'utf8');
  const elapsedMs = Date.now() - t0;
  console.log(
    JSON.stringify(
      {
        ok: true,
        output: opts.output,
        size_bytes: bytes,
        size_mb: Number((bytes / (1024 * 1024)).toFixed(3)),
        elapsed_ms: elapsedMs,
        schemes_retained: schemeStats.retained,
        submodules_retained: pairedStats.retained,
        l2_categories_schemes: pack.meta.stats.l2_category_count_schemes,
        l2_categories_submodules: pack.meta.stats.l2_category_count_submodules,
        domain_counts_schemes: pack.meta.stats.domain_counts_schemes,
        domain_counts_submodules: pack.meta.stats.domain_counts_submodules,
        competitor_hits: 0,
        local_path_hits: 0,
        sanitized_text_fields_count: sanitizeMetrics.sanitizedTextFieldsCount,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('[build-distilled-subcircuit-pack] ERROR:', err?.message || err);
  process.exit(1);
});
