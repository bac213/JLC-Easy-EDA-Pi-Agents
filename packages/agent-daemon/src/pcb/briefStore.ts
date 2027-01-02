import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  PcbBriefSchema,
  PcbConstraintsSchema,
  parsePcbBriefYaml,
  parsePcbConstraintsYaml,
  renderPcbBriefMarkdown,
  stringifyPcbBriefYaml,
  stringifyPcbConstraintsYaml,
  type PcbBrief,
  type PcbConstraints,
  type PcbPriority,
  type PcbSignalClass,
} from '@eda-pi/protocol';
import type { Pin, Scene, VerifiedDecoupling } from './scene.js';
import { common, ground } from './signalPaths.js';

export const PCB_BRIEF_YAML_REL = '.eda-agent/pcb-brief.yaml';
export const PCB_BRIEF_MD_REL = '.eda-agent/pcb-brief.md';
export const PCB_CONSTRAINTS_YAML_REL = '.eda-agent/pcb-constraints.yaml';

/**
 * Canonical multi-instance net classification & routing priority taxonomy.
 *
 * Naming convention (synced with `lessons/yaml-contracts.md` & SCH/PCB prompts):
 *   `[MODULE_]TYPE[N][_SIGNAL[M]]` — supports arbitrary multiple instances of the same type
 *   (e.g. `I2C1_SDA`/`I2C2_SDA`, `USB1_DP`/`USB2_DP`, `BUCK1_SW`/`BUCK2_SW`, `XTAL1_IN`/`XTAL2_IN`,
 *   `NFC1_ANT`/`NFC2_ANT`, `VBAT1_SENSE`/`VBAT2_SENSE`, `SPI1_SCK`/`SPI2_SCK`).
 *
 * Precedence order (specificity-first):
 *   1. Ground (`power_gnd` -> P5, left for pour/stitch)
 *   2. Digital control/flag suffixes (`_EN`, `_RST`, `_INT`, `_PG`, `_FLT`, `_FD`, `_LPD`, `_CS`...)
 *      filtered BEFORE RF/power/diff so `RF24_EN`, `NFC_FD`, `NFC_LPD`, `VBUS_EN`, `RST_N`, `BUZZ_PWM_N`
 *      never get misclassified as RF, high-current power, or differential pairs!
 *   3. P0: RF/Antenna/NFC matching (`rf`), Crystals/Ref Clocks (`clock`), Explicit/Paired Diff Pairs (`diff_pair`)
 *   4. P1: Buck/Boost switching nodes (`SW`/`LX`/`BST`), High-Z/Sensitive Analog (`*SENSE`/`ADC`/`FB`/`REF`),
 *      Primary/High-current power rails (`VBUS`/`VIN`/`VBAT` or `>=0.5mm`/`>=500mA`)
 *   5. P2: Logic power rails (`VSYS`/`VDD`/`VCC`/`3V3`/`1V8`) & `<3.5mm` local decoupling jumps
 *   6. P3: High-speed / parallel digital buses (`SPI`/`QSPI`/`SDIO`/`RMII`/`I2S`/`RGB`/`DDR`)
 *   7. P4: Low-speed comm & control (`I2C`/`UART`/`SWD`/`PWM`/`BUZZ`/`GPIO`) — yields to P0..P2!
 */
const CTRL_SUFFIX_RE =
  /(?:^|[_-])(?:n?rst\d*|rstb\d*|reset\d*|en\d*|enable\d*|pg\d*|pgood\d*|flt\d*|fault\d*|int\d*|irq\d*|lpd\d*|fd\d*|shdn\d*|wake\d*|det\d*|cs\d*|nss\d*|stat\d*|led\d*|btn\d*|key\d*|pwm\d*|buzz\d*|boot\d*)(?:[_-](?:n|b|l|h))?$/i;
const RF_RE =
  /(?:^|[_-])(?:rf\d*(?:_(?:in|out|tx|rx|ant|50r?|2g4|5g|sub1g|p|n|path|feed))?|ant\d*|antenna\d*|nfc\d*_(?:ant\d*|ac\d*|coil\d*|rf\d*)|coil\d*(?:_(?:p|n|in|out|a|b|\d+))?|lora\d*_rf\d*|ble\d*_rf\d*|wifi\d*_rf\d*|gnss\d*_rf\d*|sma\d*|ufl\d*|rfin\d*|rfout\d*)(?:$|[_-]|\d)/i;
const CLOCK_RE =
  /(?:^|[_-])(?:mclk\d*|bclk\d*|lrclk\d*|xtal\d*|osc\d*|hse\d*|lse\d*|mco\d*|x[io]n?\d*|clk_?ref\d*|ref_?clk\d*|sys_?clk\d*|pix_?clk\d*|pclk\d*)(?:$|[_-]|\d)/i;
const EXPLICIT_DIFF_RE =
  /(?:^|[_-])(?:usb\d*_?d[pmn]\d*|d[+-]|can\d*_[hl]\d*|can\d*[hl]|rs485_?\d*_[ab]\d*|eth\d*_(?:tx|rx|md)\d*[_-]?[pn]|mipi\d*_(?:clk|d\d+)[_-]?[pn]|hdmi\d*_(?:clk|d\d+|tx\d+)[_-]?[pn]|lvds\d*_(?:clk|d\d+)[_-]?[pn]|pcie\d*_(?:tx|rx|clk)\d*[_-]?[pn]|diff\d*(?:_[a-z0-9]+)*[_-]?[pn]|mic\d*[_-]?[pn]|line_?[lr]\d*[_-]?[pn]|iq\d*[_-]?[pn])(?:$|[_-])|^d[pm]$/i;
const SWITCH_NODE_RE =
  /(?:^|[_-])(?:sw\d*|lx\d*|ph\d*|bst\d*|buck\d*_sw\d*|boost\d*_sw\d*|dcdc\d*_(?:sw|lx)\d*)(?:$|[_-]|\d)/i;
const NON_SWITCH_SW_RE = /(?:swd|swdio|swclk|switch|btn|key)/i;
const ANALOG_RE =
  /(?:^|[_-])(?:vref\d*|ain\d*|aout\d*|adc\d*|dac\d*|v?sense\d*|isense\d*|i?sns\d*|v?fb\d*|comp\d*|ntc\d*|thermo\d*|audio\d*|line_?[lr]\d*|hp_?[lr]\d*|spk\d*|mic\d*)(?:$|[_-]|\d)/i;
const POWER_RAIL_RE =
  /(?:^|[_-])(?:[adp]?vcc\d*|[adp]?vdd\d*|vbus\d*|vbat\d*|vin\d*|vout\d*|vsys\d*|vcore\d*|vreg\d*|vee\d*|vneg\d*|pwr\d*|[adp]?\d+(?:\.\d+)?v\d*|[+-]\d+(?:\.\d+)?v\d*)(?:$|[_-])/i;
const PRIMARY_POWER_RE = /(?:^|[_-])(?:vbus\d*|vin\d*|vbat\d*|pwr_?in\d*|dc_?in\d*|pvdd\d*|vout\d*)(?:$|[_-])/i;
const HIGH_SPEED_BUS_RE =
  /(?:^|[_-])(?:spi\d*|qspi\d*|ospi\d*|sdio\d*|sdmmc\d*|emmc\d*|fmc\d*|fsmc\d*|ddr\d*|lpddr\d*|sram\d*|eth\d*|rmii\d*|rgmii\d*|i2s\d*|sai\d*|rgb\d*|lcd_?d\d*|sck\d*|sclk\d*|mosi\d*|miso\d*|dq\d*|dat\d*)(?:$|[_-]|\d)/i;
const LOW_SPEED_COMM_RE =
  /(?:^|[_-])(?:i2c\d*|sda\d*|scl\d*|uart\d*|usart\d*|txd?\d*|rxd?\d*|cts\d*|rts\d*|swd\d*|swdio\d*|swclk\d*|jtag\d*|tms|tck|tdi|tdo|pwm\d*|buzz\d*|led\d*|btn\d*|key\d*|hall_?out\d*)(?:$|[_-]|\d)/i;
const RESET_CTRL_RE =
  /(?:^|[_-])(?:n?rst\d*|rstb\d*|reset\d*|boot\d*|en\d*|enable\d*|cs\d*|nss\d*|int\d*|irq\d*|wake\d*|pg\d*|pgood\d*|flt\d*|fault\d*|shdn\d*|lpd\d*|fd\d*|det\d*)(?:$|[_-]|\d)/i;
const PASSIVE_REF_RE = /^(?:R|C|L|FB|RN|RP)\d+/i;

function isPairedDiffNet(netName: string, allNetNamesUpper?: ReadonlySet<string>): boolean {
  if (!allNetNamesUpper || allNetNamesUpper.size === 0) return false;
  const u = netName.trim().toUpperCase();
  if (LOW_SPEED_COMM_RE.test(u) || RESET_CTRL_RE.test(u)) return false;
  const mDpDm = u.match(/^(.+[_-])(DP|DM|DN)(\d*)$/);
  if (mDpDm) {
    const [, prefix, tok, suf] = mDpDm;
    if (tok === 'DP') {
      return allNetNamesUpper.has(`${prefix}DM${suf}`) || allNetNamesUpper.has(`${prefix}DN${suf}`);
    }
    return allNetNamesUpper.has(`${prefix}DP${suf}`);
  }
  const mUnderscore = u.match(/^(.+[_-])([PN])$/);
  if (mUnderscore) {
    const peer = `${mUnderscore[1]}${mUnderscore[2] === 'P' ? 'N' : 'P'}`;
    return allNetNamesUpper.has(peer);
  }
  const mSign = u.match(/^(.+)([+-])$/);
  if (mSign) {
    const peer = `${mSign[1]}${mSign[2] === '+' ? '-' : '+'}`;
    return allNetNamesUpper.has(peer);
  }
  return false;
}

export function extractNetInstanceGroup(netName: string): string {
  const u = netName.trim().toUpperCase();
  if (!u) return 'MISC';
  const m = u.match(
    /(?:^|[_-])((?:NFC|RF|ANT|COIL|XTAL|OSC|HSE|LSE|USB|CAN|RS485|ETH|MIPI|HDMI|LVDS|PCIE|BUCK|BOOST|DCDC|PMIC|ADC|DAC|NTC|SPI|QSPI|SDIO|EMMC|I2S|I2C|UART|USART|PWM|SWD|JTAG|VDD|VCC|AVDD|DVDD|VBUS|VBAT|VSYS|VOUT|VIN|GND|AGND|PGND|DGND)\d*)/i,
  );
  if (m && m[1]) return m[1].toUpperCase();
  const firstTok = u.split(/[_-]+/)[0];
  return firstTok && firstTok.length <= 16 ? firstTok : 'MISC';
}

export function classifyNetHeuristic(
  netName: string,
  allNetNamesUpper?: ReadonlySet<string>,
): {
  signal_class: PcbSignalClass;
  priority: PcbPriority;
} {
  const n = netName.trim();
  if (!n) return { signal_class: 'misc', priority: 'low' };
  if (ground.test(n)) return { signal_class: 'power_gnd', priority: 'high' };
  // Guard control/flag suffixes (RF24_EN, NFC_FD, NFC_LPD, VBUS_EN, RST_N, BUZZ_PWM_N) before RF/power/diff!
  if (CTRL_SUFFIX_RE.test(n)) {
    return { signal_class: RESET_CTRL_RE.test(n) ? 'reset_ctrl' : 'gpio', priority: 'normal' };
  }
  if (RF_RE.test(n)) return { signal_class: 'rf', priority: 'critical' };
  if (CLOCK_RE.test(n)) return { signal_class: 'clock', priority: 'critical' };
  if (EXPLICIT_DIFF_RE.test(n) || isPairedDiffNet(n, allNetNamesUpper)) {
    return { signal_class: 'diff_pair', priority: 'critical' };
  }
  if (ANALOG_RE.test(n)) return { signal_class: 'analog_sensitive', priority: 'high' };
  if (SWITCH_NODE_RE.test(n) && !NON_SWITCH_SW_RE.test(n)) {
    return { signal_class: 'power_rail', priority: 'critical' };
  }
  if (POWER_RAIL_RE.test(n)) return { signal_class: 'power_rail', priority: 'high' };
  if (HIGH_SPEED_BUS_RE.test(n)) return { signal_class: 'high_speed', priority: 'high' };
  if (LOW_SPEED_COMM_RE.test(n)) return { signal_class: 'gpio', priority: 'normal' };
  if (RESET_CTRL_RE.test(n)) return { signal_class: 'reset_ctrl', priority: 'normal' };
  if (/^\$/.test(n)) return { signal_class: 'misc', priority: 'normal' };
  return { signal_class: 'gpio', priority: 'normal' };
}

export type RoutingPriorityTier = 'P0' | 'P1' | 'P2' | 'P3' | 'P4' | 'P5';

export interface NetRoutingPriorityClassification {
  net: string;
  tier: RoutingPriorityTier;
  /** Rust `pipeline.rs` priority (`>= 100` enters protected critical front-of-queue lane). */
  rustPriority: number;
  signalClass: PcbSignalClass;
  groupKey: string;
  source: 'override' | 'brief' | 'regex';
  reason: string;
}

export interface RoutingPriorityPlanTier {
  tier: RoutingPriorityTier;
  label: string;
  rust_priority_range: string;
  nets: string[];
  groups: Record<string, string[]>;
  recommended_tools: string;
}

export interface RoutingPriorityPlan {
  tiers: RoutingPriorityPlanTier[];
  ordered_non_gnd_nets: string[];
  summary: string;
}

const TIER_META: Record<
  RoutingPriorityTier,
  { label: string; rustRange: string; tools: string }
> = {
  P0: {
    label: '射频/天线/晶振/差分（Rust ≥100 硬保护优先通道）',
    rustRange: '135..155',
    tools: 'coil.planar_spiral / route.qfn_escape / route.rust_3d(priority_nets)',
  },
  P1: {
    label: '开关热环路/大电流主轨/高阻模拟采样（Rust ≥100 优先）',
    rustRange: '115..125',
    tools: 'route.edit_explicit(fills) / route.rust_3d',
  },
  P2: {
    label: '逻辑电源主干与细间距退耦短跳线',
    rustRange: '85..95',
    tools: 'route.power_fanout / route.qfn_escape / route.rust_3d',
  },
  P3: {
    label: '高速/并行数字总线（SPI/SDIO/RMII/I2S/RGB/DDR）',
    rustRange: '55..65',
    tools: 'analyze.bundle_inspect → route.bus_river / route.rust_3d',
  },
  P4: {
    label: '低速通信与控制杂线（I2C/UART/SWD/PWM/GPIO · 自动礼让 P0~P2）',
    rustRange: '15..30',
    tools: 'route.rust_3d → analyze.via_pockets + route.edit_explicit',
  },
  P5: {
    label: '地网（非地全通后铺铜 + 缝合过孔闭环）',
    rustRange: '5',
    tools: 'pour.gnd_plane → via.stitch_gnd',
  },
};

export function classifyNetRoutingPriority(
  netName: string,
  opts?: {
    briefNet?: {
      signal_class?: PcbSignalClass;
      priority?: PcbPriority;
      current_ma?: number;
      trace_width_mm?: number;
      diff_peer?: string;
    } | null;
    ruleWidthMm?: number;
    overridePriorityIndex?: number;
    allNetNamesUpper?: ReadonlySet<string>;
  },
): NetRoutingPriorityClassification {
  const net = netName.trim();
  const groupKey = extractNetInstanceGroup(net);

  if (typeof opts?.overridePriorityIndex === 'number' && opts.overridePriorityIndex >= 0) {
    const score = Math.max(150, 160 - Math.min(10, opts.overridePriorityIndex));
    return {
      net,
      tier: 'P0',
      rustPriority: score,
      signalClass: opts.briefNet?.signal_class ?? classifyNetHeuristic(net, opts.allNetNamesUpper).signal_class,
      groupKey,
      source: 'override',
      reason: `显式 priority_nets[${opts.overridePriorityIndex}] 置顶`,
    };
  }

  const heur = classifyNetHeuristic(net, opts?.allNetNamesUpper);
  const brief = opts?.briefNet;
  const hasBrief = Boolean(brief && (brief.signal_class || brief.priority || brief.diff_peer));
  const signalClass: PcbSignalClass = brief?.diff_peer
    ? 'diff_pair'
    : brief?.signal_class ?? heur.signal_class;
  const briefPriority = brief?.priority;
  const source: 'brief' | 'regex' = hasBrief ? 'brief' : 'regex';
  const isSwitch = SWITCH_NODE_RE.test(net) && !NON_SWITCH_SW_RE.test(net) && !CTRL_SUFFIX_RE.test(net);
  const widthMm = Math.max(opts?.ruleWidthMm ?? 0, brief?.trace_width_mm ?? 0);
  const currentMa = brief?.current_ma ?? 0;

  if (signalClass === 'power_gnd' || ground.test(net)) {
    return { net, tier: 'P5', rustPriority: 5, signalClass: 'power_gnd', groupKey, source, reason: '地网留作铺铜/缝合' };
  }
  if (signalClass === 'rf') {
    return { net, tier: 'P0', rustPriority: 150, signalClass, groupKey, source, reason: '射频/天线/匹配网' };
  }
  if (signalClass === 'clock') {
    return { net, tier: 'P0', rustPriority: 145, signalClass, groupKey, source, reason: '晶振/参考时钟' };
  }
  if (signalClass === 'diff_pair') {
    return { net, tier: 'P0', rustPriority: 140, signalClass, groupKey, source, reason: '高速差分对' };
  }
  if (isSwitch) {
    return { net, tier: 'P1', rustPriority: 125, signalClass: 'power_rail', groupKey, source, reason: 'Buck/Boost 开关热环路节点' };
  }
  if (signalClass === 'analog_sensitive') {
    return { net, tier: 'P1', rustPriority: 120, signalClass, groupKey, source, reason: '高阻/敏感模拟采样' };
  }
  if (briefPriority === 'critical') {
    return { net, tier: 'P0', rustPriority: 135, signalClass, groupKey, source: 'brief', reason: 'pcb-brief 标定 critical' };
  }
  if (signalClass === 'power_rail') {
    const isPrimary = PRIMARY_POWER_RE.test(net) || currentMa >= 500 || widthMm >= 0.49;
    return isPrimary
      ? { net, tier: 'P1', rustPriority: 115, signalClass, groupKey, source, reason: '大电流/主电源输入干道' }
      : { net, tier: 'P2', rustPriority: 85, signalClass, groupKey, source, reason: '逻辑电源轨' };
  }
  if (signalClass === 'high_speed') {
    return { net, tier: 'P3', rustPriority: 60, signalClass, groupKey, source, reason: '高速/并行数字总线' };
  }
  if (briefPriority === 'high') {
    return { net, tier: 'P3', rustPriority: 55, signalClass, groupKey, source: 'brief', reason: 'pcb-brief 标定 high' };
  }
  if (LOW_SPEED_COMM_RE.test(net)) {
    return { net, tier: 'P4', rustPriority: 30, signalClass, groupKey, source, reason: '低速串行/PWM（礼让 P0~P2）' };
  }
  if (signalClass === 'reset_ctrl') {
    return { net, tier: 'P4', rustPriority: 25, signalClass, groupKey, source, reason: '控制/使能/复位信号（礼让 P0~P2）' };
  }
  if (briefPriority === 'low') {
    return { net, tier: 'P4', rustPriority: 15, signalClass, groupKey, source: 'brief', reason: 'pcb-brief 标定 low' };
  }
  return { net, tier: 'P4', rustPriority: 20, signalClass, groupKey, source, reason: '普通信号/杂线（礼让 P0~P2）' };
}

export function buildRoutingPriorityPlan(
  nets: ReadonlyArray<string>,
  opts?: {
    brief?: PcbBrief | null;
    constraints?: PcbConstraints | null;
    priorityNets?: ReadonlyArray<string>;
    netWidthsMm?: Record<string, number>;
  },
): RoutingPriorityPlan {
  const uniqueNets = [...new Set(nets.map((n) => n.trim()).filter(Boolean))];
  const allUpper = new Set(uniqueNets.map((n) => n.toUpperCase()));
  const briefMap = new Map<string, NonNullable<PcbBrief['nets']>[number]>();
  for (const bn of opts?.brief?.nets ?? []) {
    if (bn?.name) briefMap.set(bn.name.trim().toUpperCase(), bn);
  }
  const overrideIdxMap = new Map<string, number>();
  for (let i = 0; i < (opts?.priorityNets?.length ?? 0); i++) {
    const k = String(opts?.priorityNets?.[i] ?? '').trim().toUpperCase();
    if (k && !overrideIdxMap.has(k)) overrideIdxMap.set(k, i);
  }

  const classified = uniqueNets.map((net) => {
    const u = net.toUpperCase();
    return classifyNetRoutingPriority(net, {
      briefNet: briefMap.get(u) ?? null,
      ruleWidthMm: opts?.netWidthsMm?.[net],
      overridePriorityIndex: overrideIdxMap.get(u),
      allNetNamesUpper: allUpper,
    });
  });

  const tierOrder: RoutingPriorityTier[] = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
  const tiers: RoutingPriorityPlanTier[] = [];
  const orderedNonGnd: string[] = [];

  for (const t of tierOrder) {
    const items = classified
      .filter((c) => c.tier === t)
      .sort((a, b) => b.rustPriority - a.rustPriority || a.net.localeCompare(b.net));
    if (items.length === 0) continue;
    const groups: Record<string, string[]> = {};
    for (const it of items) {
      const arr = groups[it.groupKey] ?? [];
      arr.push(it.net);
      groups[it.groupKey] = arr;
      if (t !== 'P5') orderedNonGnd.push(it.net);
    }
    const meta = TIER_META[t];
    tiers.push({
      tier: t,
      label: meta.label,
      rust_priority_range: meta.rustRange,
      nets: items.map((i) => i.net),
      groups,
      recommended_tools: meta.tools,
    });
  }

  const summary = tiers
    .map((t) => `${t.tier}[${t.nets.slice(0, 6).join(',')}${t.nets.length > 6 ? `...+${t.nets.length - 6}` : ''}]`)
    .join(' → ');

  return {
    tiers,
    ordered_non_gnd_nets: orderedNonGnd,
    summary: summary || '(无待布网络)',
  };
}

export interface ParallelBusGroup {
  prefix: string;
  members: Array<{ net: string; bitIndex: number }>;
}

/**
 * Detect parallel multi-bit digital bus families (`>= 3` distinct nets sharing a common prefix + bit index),
 * e.g. `DEC1_B0..DEC1_B12`, `TM_MMT0..TM_MMT3`, `DATA_0..DATA_7`, `SEG_A..SEG_G`.
 * Excludes power/GND rails and anonymous `$*` auto-nets, and NEVER groups 2-net pairs like `I2C_SDA/SCL`.
 */
export function detectParallelBusGroups(nets: ReadonlyArray<string>): ParallelBusGroup[] {
  const isPowerOrGnd = (u: string): boolean =>
    /^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|EARTH|CHASSIS|0V|VCC|VDD|VBUS|VIN|VBAT|VSYS|VREF|3V3|5V|1V8|12V|24V)(?:$|[_+-])/.test(
      u,
    );

  const buckets = new Map<string, Map<string, { net: string; bitIndex: number }>>();
  const seenNets = new Set<string>();

  for (const raw of nets) {
    const net = String(raw ?? '').trim();
    if (!net || net.startsWith('$')) continue;
    const upper = net.toUpperCase();
    if (seenNets.has(upper) || isPowerOrGnd(upper)) continue;
    seenNets.add(upper);

    let prefix = '';
    let bitIndex = -1;
    const numMatch = /^([A-Z][A-Z0-9_]*?[A-Z_])(\d{1,2})$/.exec(upper);
    if (numMatch) {
      prefix = numMatch[1];
      bitIndex = Number(numMatch[2]);
    } else {
      const alphaMatch = /^([A-Z][A-Z0-9_]*_)([A-H])$/.exec(upper);
      if (alphaMatch) {
        prefix = alphaMatch[1];
        bitIndex = alphaMatch[2].charCodeAt(0) - 65;
      }
    }
    if (!prefix || bitIndex < 0) continue;

    let map = buckets.get(prefix);
    if (!map) {
      map = new Map();
      buckets.set(prefix, map);
    }
    map.set(upper, { net, bitIndex });
  }

  const groups: ParallelBusGroup[] = [];
  for (const [prefix, map] of buckets.entries()) {
    if (map.size < 3) continue;
    const members = [...map.values()].sort(
      (a, b) => a.bitIndex - b.bitIndex || a.net.localeCompare(b.net),
    );
    groups.push({ prefix, members });
  }

  groups.sort((a, b) => b.members.length - a.members.length || a.prefix.localeCompare(b.prefix));
  return groups;
}

function safeResolveAgentFile(workspaceDir: string, relPath: string): string {
  const root = path.resolve(workspaceDir);
  const full = path.resolve(root, relPath);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('路径越出当前工程目录');
  }
  return full;
}

export function readPcbBrief(workspaceDir: string): PcbBrief | null {
  try {
    const file = safeResolveAgentFile(workspaceDir, PCB_BRIEF_YAML_REL);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    return parsePcbBriefYaml(raw);
  } catch {
    return null;
  }
}

export function savePcbBrief(
  workspaceDir: string,
  input: unknown,
): { brief: PcbBrief; yamlPath: string; mdPath: string } {
  const yamlPath = safeResolveAgentFile(workspaceDir, PCB_BRIEF_YAML_REL);
  const mdPath = safeResolveAgentFile(workspaceDir, PCB_BRIEF_MD_REL);
  const base = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const brief = PcbBriefSchema.parse({
    ...base,
    generated_at: typeof base.generated_at === 'string' && base.generated_at.trim()
      ? base.generated_at
      : new Date().toISOString(),
  });
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  fs.writeFileSync(yamlPath, stringifyPcbBriefYaml(brief), 'utf8');
  fs.writeFileSync(mdPath, renderPcbBriefMarkdown(brief), 'utf8');
  return { brief, yamlPath, mdPath };
}

export function readPcbConstraintsStrict(workspaceDir: string): PcbConstraints | null {
  const file = safeResolveAgentFile(workspaceDir, PCB_CONSTRAINTS_YAML_REL);
  if (!fs.existsSync(file)) return null;
  try {
    return parsePcbConstraintsYaml(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`现有 ${PCB_CONSTRAINTS_YAML_REL} 解析或 Schema 校验失败，已拒绝静默覆盖（请先修复 YAML）：${detail}`);
  }
}

export function inspectPcbConstraintsFile(workspaceDir: string): {
  constraints: PcbConstraints | null;
  parseError?: string;
} {
  try {
    return { constraints: readPcbConstraintsStrict(workspaceDir) };
  } catch (err) {
    return {
      constraints: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readPcbConstraints(workspaceDir: string): PcbConstraints | null {
  try {
    return readPcbConstraintsStrict(workspaceDir);
  } catch {
    return null;
  }
}

export function savePcbConstraints(
  workspaceDir: string,
  input: unknown,
): { constraints: PcbConstraints; yamlPath: string } {
  const yamlPath = safeResolveAgentFile(workspaceDir, PCB_CONSTRAINTS_YAML_REL);
  const constraints = PcbConstraintsSchema.parse(input);
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  fs.writeFileSync(yamlPath, stringifyPcbConstraintsYaml(constraints), 'utf8');
  return { constraints, yamlPath };
}

interface ContractScanSummary {
  has_plan_yaml: boolean;
  plan_project?: string;
  plan_tasks: Array<{
    id: string;
    name: string;
    status?: string;
    target_page?: string;
    in_scope?: string[];
  }>;
  circuit_files: string[];
  modules: Array<{
    file: string;
    module_id: string;
    components: Array<{ ref: string; value?: string; part?: string; package?: string; dnp?: boolean }>;
    nets: Array<{ name: string; members: string[] }>;
  }>;
}

function collectCircuitYamls(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 3 || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCircuitYamls(full, depth + 1, out);
    } else if (entry.isFile() && /^circuit(?:[-_].+)?\.ya?ml$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function scanExistingSchContracts(workspaceDir: string): ContractScanSummary {
  const agentDir = safeResolveAgentFile(workspaceDir, '.eda-agent');
  const out: ContractScanSummary = {
    has_plan_yaml: false,
    plan_tasks: [],
    circuit_files: [],
    modules: [],
  };
  if (!fs.existsSync(agentDir)) return out;

  const planPath = path.join(agentDir, 'plan.yaml');
  if (fs.existsSync(planPath)) {
    out.has_plan_yaml = true;
    try {
      const parsed = parseYaml(fs.readFileSync(planPath, 'utf8')) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.project === 'string') out.plan_project = parsed.project;
        if (Array.isArray(parsed.tasks)) {
          for (const t of parsed.tasks) {
            if (!t || typeof t !== 'object') continue;
            const rec = t as Record<string, unknown>;
            out.plan_tasks.push({
              id: String(rec.id ?? ''),
              name: String(rec.name ?? rec.title ?? rec.id ?? ''),
              status: typeof rec.status === 'string' ? rec.status : undefined,
              target_page: typeof rec.target_page === 'string' ? rec.target_page : undefined,
              in_scope: Array.isArray(rec.in_scope) ? rec.in_scope.map(String) : undefined,
            });
          }
        }
      }
    } catch {
      /* tolerate malformed draft plan */
    }
  }

  for (const full of collectCircuitYamls(agentDir)) {
    const rel = path.relative(workspaceDir, full).replace(/\\/g, '/');
    out.circuit_files.push(rel);
    try {
      const parsed = parseYaml(fs.readFileSync(full, 'utf8')) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') continue;
      const moduleId = String(
        parsed.module ?? parsed.task_id ?? parsed.id ?? path.basename(path.dirname(full)),
      );
      const components: ContractScanSummary['modules'][number]['components'] = [];
      if (Array.isArray(parsed.components)) {
        for (const c of parsed.components) {
          if (!c || typeof c !== 'object') continue;
          const rec = c as Record<string, unknown>;
          const ref = String(rec.ref ?? rec.designator ?? '').trim();
          if (!ref) continue;
          components.push({
            ref,
            value: typeof rec.value === 'string' ? rec.value : undefined,
            part: typeof rec.part === 'string' ? rec.part : typeof rec.mpn === 'string' ? rec.mpn : undefined,
            package: typeof rec.package === 'string' ? rec.package : undefined,
            dnp: rec.dnp === true ? true : undefined,
          });
        }
      }
      const nets: ContractScanSummary['modules'][number]['nets'] = [];
      if (Array.isArray(parsed.nets)) {
        for (const n of parsed.nets) {
          if (!n || typeof n !== 'object') continue;
          const rec = n as Record<string, unknown>;
          const name = String(rec.name ?? '').trim();
          if (!name) continue;
          const rawMembers = Array.isArray(rec.pins)
            ? rec.pins
            : Array.isArray(rec.connections)
              ? rec.connections
              : Array.isArray(rec.members)
                ? rec.members
                : [];
          nets.push({ name, members: rawMembers.map(String).slice(0, 24) });
        }
      }
      out.modules.push({ file: rel, module_id: moduleId, components, nets });
    } catch {
      /* ignore unparseable draft */
    }
  }

  return out;
}

export interface PcbHandoffScanResult {
  workspace: string;
  detected_source: 'agent_contract' | 'human_schematic' | 'hybrid';
  has_existing_brief: boolean;
  existing_brief_summary?: {
    source: string;
    modules: number;
    nets: number;
    peripherals: number;
    unverified_uncertain: number;
  };
  contracts: ContractScanSummary;
  pcb?: {
    pcb_id: string;
    pcb_uuid?: string;
    project_uuid?: string;
    board_mm: { width: number; height: number };
    total_parts: number;
    total_nets: number;
    anchors_and_ics: Array<{
      ref: string;
      name?: string;
      pin_count: number;
      dnp?: boolean;
      signal_nets: string[];
      power_nets: string[];
    }>;
    decoupling_candidates: Array<{
      ref: string;
      name?: string;
      power_net: string;
      return_net: string;
      shared_ics_on_rail: string[];
      needs_ownership_confirm: boolean;
    }>;
    signal_passives: Array<{
      ref: string;
      name?: string;
      nets: string[];
      adjacent_ics: string[];
      dnp?: boolean;
    }>;
    nets_summary: Array<{
      name: string;
      suggested_class: PcbSignalClass;
      suggested_priority: PcbPriority;
      pin_count: number;
      sample_pins: string[];
    }>;
    diff_vs_contract?: {
      only_in_circuit_yaml: string[];
      only_in_pcb: string[];
    };
    missing_decoupling_ics?: Array<{
      ref: string;
      power_nets: string[];
      reason: string;
    }>;
  };
}

export function scanProjectForPcbHandoff(
  workspaceDir: string,
  pcbScene?: Scene,
): PcbHandoffScanResult {
  const contracts = scanExistingSchContracts(workspaceDir);
  const existingBrief = readPcbBrief(workspaceDir);
  const hasContracts = contracts.has_plan_yaml || contracts.circuit_files.length > 0;
  const detected_source: PcbHandoffScanResult['detected_source'] = hasContracts
    ? pcbScene
      ? 'agent_contract'
      : 'agent_contract'
    : 'human_schematic';

  const result: PcbHandoffScanResult = {
    workspace: workspaceDir.replace(/\\/g, '/'),
    detected_source,
    has_existing_brief: Boolean(existingBrief),
    ...(existingBrief
      ? {
          existing_brief_summary: {
            source: existingBrief.source,
            modules: existingBrief.modules.length,
            nets: existingBrief.nets.length,
            peripherals: existingBrief.decoupling_and_peripherals.length,
            unverified_uncertain: existingBrief.uncertain_items.filter((u) => !u.verified).length,
          },
        }
      : {}),
    contracts,
  };

  if (!pcbScene) return result;

  const netPins = new Map<string, Array<{ ref: string; pin: string; isPassive: boolean }>>();
  const icRefs = new Set<string>();
  const anchors_and_ics: NonNullable<PcbHandoffScanResult['pcb']>['anchors_and_ics'] = [];

  for (const part of pcbScene.parts) {
    const isPassive = PASSIVE_REF_RE.test(part.ref) && part.pins.length <= 2;
    if (!isPassive) icRefs.add(part.ref);
    for (const p of part.pins) {
      if (!p.net) continue;
      const list = netPins.get(p.net) ?? [];
      list.push({ ref: part.ref, pin: p.number, isPassive });
      netPins.set(p.net, list);
    }
    if (!isPassive) {
      const sigNets = new Set<string>();
      const pwrNets = new Set<string>();
      for (const p of part.pins) {
        if (!p.net) continue;
        const cls = classifyNetHeuristic(p.net).signal_class;
        if (cls === 'power_rail' || cls === 'power_gnd') pwrNets.add(p.net);
        else sigNets.add(p.net);
      }
      anchors_and_ics.push({
        ref: part.ref,
        name: part.name,
        pin_count: part.pins.length,
        dnp: part.addIntoBom === false ? true : undefined,
        signal_nets: [...sigNets].slice(0, 24),
        power_nets: [...pwrNets].slice(0, 12),
      });
    }
  }

  const decoupling_candidates: NonNullable<PcbHandoffScanResult['pcb']>['decoupling_candidates'] = [];
  const signal_passives: NonNullable<PcbHandoffScanResult['pcb']>['signal_passives'] = [];

  for (const part of pcbScene.parts) {
    const isPassive = PASSIVE_REF_RE.test(part.ref) && part.pins.length === 2;
    if (!isPassive) continue;
    const n0 = part.pins[0]?.net ?? '';
    const n1 = part.pins[1]?.net ?? '';
    const c0 = classifyNetHeuristic(n0).signal_class;
    const c1 = classifyNetHeuristic(n1).signal_class;
    const isCap = /^C\d+/i.test(part.ref);

    if (
      isCap &&
      ((c0 === 'power_rail' && c1 === 'power_gnd') || (c1 === 'power_rail' && c0 === 'power_gnd'))
    ) {
      const powerNet = c0 === 'power_rail' ? n0 : n1;
      const returnNet = c0 === 'power_gnd' ? n0 : n1;
      const sharedIcs = [
        ...new Set(
          (netPins.get(powerNet) ?? []).filter((e) => !e.isPassive).map((e) => e.ref),
        ),
      ];
      decoupling_candidates.push({
        ref: part.ref,
        name: part.name,
        power_net: powerNet,
        return_net: returnNet,
        shared_ics_on_rail: sharedIcs,
        needs_ownership_confirm: sharedIcs.length !== 1,
      });
    } else {
      const nets = [n0, n1].filter(Boolean);
      const adj = new Set<string>();
      for (const net of nets) {
        if (ground.test(net)) continue;
        for (const e of netPins.get(net) ?? []) {
          if (!e.isPassive) adj.add(`${e.ref}.${e.pin}`);
        }
      }
      signal_passives.push({
        ref: part.ref,
        name: part.name,
        nets,
        adjacent_ics: [...adj].slice(0, 8),
        dnp: part.addIntoBom === false ? true : undefined,
      });
    }
  }

  const prioRank: Record<PcbPriority, number> = { critical: 0, high: 1, normal: 2, low: 3 };
  const nets_summary = [...netPins.entries()]
    .map(([name, pins]) => {
      const { signal_class, priority } = classifyNetHeuristic(name);
      return {
        name,
        suggested_class: signal_class,
        suggested_priority: priority,
        pin_count: pins.length,
        sample_pins: pins.slice(0, 8).map((p) => `${p.ref}.${p.pin}`),
      };
    })
    .sort((a, b) => prioRank[a.suggested_priority] - prioRank[b.suggested_priority] || b.pin_count - a.pin_count)
    .slice(0, 120);

  let diff_vs_contract: NonNullable<PcbHandoffScanResult['pcb']>['diff_vs_contract'];
  if (contracts.modules.length > 0) {
    const contractRefs = new Set(
      contracts.modules.flatMap((m) => m.components.map((c) => c.ref.toUpperCase())),
    );
    const pcbRefs = new Set(pcbScene.parts.map((p) => p.ref.toUpperCase()));
    const onlyInContract = [...contractRefs].filter((r) => !pcbRefs.has(r)).slice(0, 40);
    const onlyInPcb = [...pcbRefs].filter((r) => !contractRefs.has(r)).slice(0, 40);
    diff_vs_contract = { only_in_circuit_yaml: onlyInContract, only_in_pcb: onlyInPcb };
    if (onlyInPcb.length > 0 && contractRefs.size > 0) {
      result.detected_source = 'hybrid';
    }
  }

  const boardW = Math.round((pcbScene.board.maxXNm - pcbScene.board.minXNm) / 10_000) / 100;
  const boardH = Math.round((pcbScene.board.maxYNm - pcbScene.board.minYNm) / 10_000) / 100;

  const railsWithDecoupling = new Set(
    decoupling_candidates.map((c) => c.power_net.toUpperCase()),
  );
  const missing_decoupling_ics = anchors_and_ics
    .filter((ic) => !ic.dnp && ic.pin_count >= 6 && ic.power_nets.length > 0)
    .map((ic) => {
      const uncovered = ic.power_nets.filter(
        (rail) =>
          classifyNetHeuristic(rail).signal_class === 'power_rail' &&
          !railsWithDecoupling.has(rail.toUpperCase()),
      );
      return uncovered.length > 0
        ? {
            ref: ic.ref,
            power_nets: uncovered,
            reason: `该 IC 的供电轨 [${uncovered.join(', ')}] 在全板未发现跨电源-地退耦电容，请核查原理图是否漏装或以磁珠/RC 串联滤波接入`,
          }
        : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(0, 40);

  result.pcb = {
    pcb_id: pcbScene.target.pcb.slice(-8),
    pcb_uuid: pcbScene.target.pcb,
    project_uuid: pcbScene.target.project,
    board_mm: { width: boardW, height: boardH },
    total_parts: pcbScene.parts.length,
    total_nets: netPins.size,
    anchors_and_ics: anchors_and_ics.slice(0, 40),
    decoupling_candidates: decoupling_candidates.slice(0, 80),
    signal_passives: signal_passives.slice(0, 120),
    nets_summary,
    ...(diff_vs_contract ? { diff_vs_contract } : {}),
    ...(missing_decoupling_ics.length > 0 ? { missing_decoupling_ics } : {}),
  };

  return result;
}

export interface BriefWorkbenchEvidenceItem {
  id: string;
  ref: string;
  pin?: string;
  pinName?: string;
  net: string;
  summary: string;
  source: 'contract' | 'schematic' | 'pcb' | 'inferred';
  verified: boolean;
  gapHint?: string;
}

/**
 * Resolve verified IC <-> decoupling/shunt bindings from `.eda-agent/pcb-brief.yaml`
 * for the live PCB snapshot. Only `verified: true` entries with an unambiguous power
 * pin on the target IC are admitted — multi-VDD ICs without an explicit `target_pin`
 * are never guessed.
 */
export function resolveVerifiedDecouplingForScene(
  scene: Scene,
  brief: PcbBrief | null | undefined,
): VerifiedDecoupling[] {
  if (!brief?.decoupling_and_peripherals.length) return [];
  const selectedIds = new Set(scene.selected);
  const selectedParts = scene.parts.filter((p) => selectedIds.has(p.id));
  const candidateAnchors = selectedParts.length
    ? selectedParts.filter((p) => !(/^[RC]\d+$/i.test(p.ref) && p.pins.length === 2))
    : [];
  const anchorList = candidateAnchors.length ? candidateAnchors : selectedParts;
  if (!anchorList.length) return [];

  const anchorByRef = new Map(anchorList.map((a) => [a.ref.toUpperCase(), a]));
  const partByRef = new Map<string, typeof scene.parts[number] | null>();
  for (const part of scene.parts) {
    const key = part.ref.toUpperCase();
    partByRef.set(key, partByRef.has(key) ? null : part);
  }

  const out = new Map<string, VerifiedDecoupling>();
  for (const entry of brief.decoupling_and_peripherals) {
    if (!entry.verified) continue;
    const anchor = anchorByRef.get(entry.target_ic.toUpperCase());
    if (!anchor) continue;
    const cap = partByRef.get(entry.ref.toUpperCase());
    if (!cap || !/^[RC]\d+$/i.test(cap.ref) || cap.pins.length !== 2) continue;
    if (!cap.pins.every((p) => p.net && common.test(p.net))) continue;

    const powerPins = cap.pins.filter((p) => p.net && !ground.test(p.net));
    const powerPin =
      powerPins.find((p) => p.net === entry.net) ??
      powerPins.find((p) => p.net.toUpperCase() === entry.net.toUpperCase()) ??
      (powerPins.length === 1 ? powerPins[0] : undefined);
    if (!powerPin) continue;

    let targetPin: Pin | undefined;
    if (entry.target_pin?.trim()) {
      const wanted = entry.target_pin.trim();
      targetPin = anchor.pins.find((t) => t.number === wanted && t.net === powerPin.net);
    } else {
      const matching = anchor.pins.filter((t) => t.net === powerPin.net);
      if (matching.length === 1) targetPin = matching[0];
    }
    if (!targetPin) continue;

    out.set(cap.ref.toUpperCase(), {
      ref: cap.ref,
      targetIc: anchor.ref,
      targetPin: targetPin.number,
      net: powerPin.net,
    });
  }

  return [...out.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref, 'en', { numeric: true }),
  );
}

/**
 * Project verified pin names, signal classes, and decoupling ownership from
 * `.eda-agent/pcb-brief.yaml` into both `localEvidence` (AI trial) and the
 * Pinion PCB Workbench inspector.
 */
export function projectBriefForAnchor(
  brief: PcbBrief | null | undefined,
  anchorRef: string,
  moveRefs: readonly string[],
  anchorPins?: readonly Pin[],
): {
  pinNames: Map<string, string>;
  netClasses: Record<string, { signal_class: PcbSignalClass; priority: PcbPriority; route_note?: string }>;
  evidence: BriefWorkbenchEvidenceItem[];
} {
  const pinNames = new Map<string, string>();
  const netClasses: Record<
    string,
    { signal_class: PcbSignalClass; priority: PcbPriority; route_note?: string }
  > = {};
  const evidence: BriefWorkbenchEvidenceItem[] = [];
  if (!brief) return { pinNames, netClasses, evidence };

  const anchorUpper = anchorRef.toUpperCase();
  const moveSet = new Set(moveRefs.map((r) => r.toUpperCase()));
  const evSource: BriefWorkbenchEvidenceItem['source'] =
    brief.source === 'agent_contract' ? 'contract' : 'schematic';

  for (const pf of brief.pin_functions) {
    if (pf.ref.toUpperCase() === anchorUpper) {
      pinNames.set(pf.pin, pf.name);
    }
  }

  for (const net of brief.nets) {
    netClasses[net.name] = {
      signal_class: net.signal_class,
      priority: net.priority,
      ...(net.route_note ? { route_note: net.route_note } : {}),
    };
  }

  for (const p of brief.decoupling_and_peripherals) {
    if (p.target_ic.toUpperCase() !== anchorUpper && !moveSet.has(p.ref.toUpperCase())) continue;
    if (p.target_ic.toUpperCase() === anchorUpper && p.target_pin && p.target_pin_name && !pinNames.has(p.target_pin)) {
      pinNames.set(p.target_pin, p.target_pin_name);
    }
    const cls = netClasses[p.net];
    let multiPowerPinHint: string | undefined;
    if (p.verified && p.target_ic.toUpperCase() === anchorUpper && !p.target_pin && anchorPins?.length) {
      const sameNetPins = anchorPins.filter((ap) => ap.net === p.net);
      if (sameNetPins.length > 1) {
        multiPowerPinHint = `已确认归属 ${p.target_ic}，但 ${p.net} 对应多个电源脚（pin ${sameNetPins.map((x) => x.number).join(' / ')}），请在 pcb-brief.yaml 指定 target_pin 后自动纳入候选`;
      }
    }
    const effectiveVerified = p.verified && !multiPowerPinHint;
    evidence.push({
      id: `brief-${p.ref}`,
      ref: p.ref,
      pin: p.target_pin,
      pinName: p.target_pin_name ?? (p.target_pin ? pinNames.get(p.target_pin) : undefined),
      net: p.net,
      summary: [
        `${p.role}${p.value ? ` (${p.value})` : ''}`,
        `→ ${p.target_ic}${p.target_pin ? `.${p.target_pin}` : ''}`,
        cls ? `[${cls.signal_class}/${cls.priority}]` : '',
        cls?.route_note ?? '',
      ]
        .filter(Boolean)
        .join(' · '),
      source: effectiveVerified ? evSource : 'inferred',
      verified: effectiveVerified,
      ...(multiPowerPinHint
        ? { gapHint: multiPowerPinHint }
        : p.verified
          ? {}
          : { gapHint: p.uncertain_reason || '来自 pcb-brief 待核实条目，请人工确认归属' }),
    });
  }

  for (const u of brief.uncertain_items) {
    if (u.verified) continue;
    const upperTarget = u.target.toUpperCase();
    if (upperTarget.includes(anchorUpper) || [...moveSet].some((r) => upperTarget.includes(r))) {
      evidence.push({
        id: `brief-unc-${u.id}`,
        ref: u.target,
        net: '待确认',
        summary: u.question,
        source: 'inferred',
        verified: false,
        gapHint: u.candidates.length ? `候选：${u.candidates.join(' / ')}` : '请人工确认后更新 pcb-brief.yaml',
      });
    }
  }

  return { pinNames, netClasses, evidence };
}
