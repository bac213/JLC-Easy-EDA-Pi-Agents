import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  estimateSchematicTextBBox,
  roundHalf,
  type WireCrossingStats,
} from '../edaGeometry.js';
import {
  getParsedNetlist,
  resolveSourcePageIdentity,
  runDrcCheck,
  type ParsedNetlist,
} from '../edaInspectService.js';
import {
  classifyPowerOrGroundNet,
  ensureTargetSchematicPage,
  type PinLocation,
} from '../edaSchematicWriteService.js';
import { getLessonSkillStore } from '../lessonSkillStore.js';
import {
  runDraftJudgeAdvisor,
  translateDraftJudgeAlerts,
  type DraftJudgeAlert,
  type DraftJudgeComponentInput,
  type DraftJudgePageInput,
  type DraftJudgeReport,
} from '../schNeuralAdvisor.js';
import { discoverClusters } from './clusterDiscovery.js';
import { AUTO_NET_RE, INTENTIONAL_SINGLE_PIN_RE, findSimilarNetName, str } from './helpers.js';
import {
  collectFullPagePrimitives,
  compareBlueprintsWithNetlist,
  inspectPageGeometry,
  loadWorkspaceBlueprints,
  type CollectedPagePrimitives,
} from './snapshotAndDiff.js';

// ============================================================================
// Public Tool 1: auditSchematic (Read-Only Comprehensive Page / Project Audit)
// ============================================================================

export interface ElectricalIntentIssue {
  code: 'E008' | 'E009' | 'E010' | 'E011' | 'I001' | 'I002' | 'I003' | 'I004';
  severity: 'error' | 'warning';
  net?: string;
  refs: string[];
  detail: string;
}

export interface AuditPageFlagRecord {
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  net: string;
  x: number;
  y: number;
}

export type SchematicAuditVerdict = 'passed' | 'passed_with_open_items' | 'incomplete';

const SHUNT_CLAMP_DIODE_RE = /(?:PESD|ESD|TVS|SMAJ|SMBJ|SMCJ|SMF|ZENER|BZT|BZV|MMBZ|BAV|1N4148|1N5819|SS14|SS34|BAT54|SCHOTTKY)/i;
const LED_PART_RE = /(?:^LED\d+|\bLED\b|KT-0603|KT-0805|GL0805|XL-1608|WS2812|0603[RGBWY]|0805[RGBWY])/i;
const POLARIZED_CAP_RE = /(?:ELEC|TANT|电解|钽电容|ALUM|CPOL)/i;
const ANODE_OR_POS_PIN_RE = /^(?:A|ANODE|\+|POS|POSITIVE)$/i;
const IC_SUPPLY_PIN_RE = /^(?:VCC|VDD|AVDD|DVDD|IOVDD|VDDIO|VSYS|VIN|VBAT|V\+|\+5V|\+3V3|\+3\.3V)$/i;
const STRICT_GND_PIN_RE = /^(?:GND|AGND|PGND|DGND|VSS|AVSS|DVSS|PVSS|GNDA|GNDP|0V)$/i;
const GROUND_NET_RE = /^(?:GND|AGND|PGND|DGND|VSS|GNDA|GNDP|0V)$/i;
const TWO_PIN_SHORT_EXEMPT_REF_RE = /^(?:TP|MH|H|FID|JP|NT|SJ)\d*$/i;
const TWO_PIN_SHORT_EXEMPT_PART_RE = /(?:JUMPER|NET.?TIE|SHORT|SHUNT|TEST.?POINT|FIDUCIAL)/i;
const OPTO_ISOLATOR_RE = /\b(?:PC817|EL817|LTV-?817|TLP185|TLP291|TLP521|6N137|HCPL|ADUM\d|ISO7\d|ISO6\d|CA-?IS\d|NSI8\d|SI86\d|OPTO|OPTOCOUPLER)\b|光耦|数字隔离/i;
const OPTO_PRI_PIN_RE = /^(?:A|K|ANODE|CATHODE|LED_?[AK]?|VDD1|VCC1|GND1|VSS1|IN1|VIN1|TX1|RX1)$/i;
const OPTO_SEC_PIN_RE = /^(?:C|E|COL|COLLECTOR|EMIT|EMITTER|VDD2|VCC2|GND2|VSS2|OUT2|VOUT2|TX2|RX2)$/i;
const TYPEC_CONN_RE = /(?:TYPE-?C|USB-?C|USBC)/i;
const TYPEC_CC_PIN_RE = /^CC[12]$/i;
const OPEN_DRAIN_PIN_RE = /^(?:N?FAULT|N?INT\d*|IRQ\d*|PGOOD|PG|I2C\d*_(?:SCL|SDA)|SCL\d*|SDA\d*)$/i;
const MCU_NRST_PIN_RE = /^(?:N?RST|RESET|NRESET|MCLR)$/i;
const EXPLICIT_VOLTAGE_TOKEN_RE = /(?:^|[_\-+\s])(?:\d+(?:\.\d+)?V|\d+V\d+|\d+_\d+V|V\d+(?:\.\d+)?|V\d+_\d+|\d+(?:\.\d+)?MV)(?:$|[_\-\sA-Z])/i;
const UNNAMED_REF_RAIL_RE = /^(?:VREF\+?$|AREF$|VREFP$|VREF_(?:ANA|DAC|ADC|INT|EXT)$)/i;

function isGroundNetName(netName: string): boolean {
  const n = netName.trim();
  return Boolean(n) && (GROUND_NET_RE.test(n) || classifyPowerOrGroundNet(n) === 'GND');
}

/**
 * Detect power/reference rails whose net names carry no explicit numeric voltage token (e.g. `VCC`, `VDD`,
 * `AVDD`, `VBAT`, `VREF`, `VIN`, `VOUT`) so review reports never silently assume rail voltages.
 */
export function detectUnnamedVoltagePowerRails(netlist: ParsedNetlist): string[] {
  const unnamed = new Set<string>();
  for (const [netName, pins] of netlist.nets.entries()) {
    const clean = netName.trim();
    if (!clean || AUTO_NET_RE.test(clean)) continue;
    if (!pins.some((p) => !p.dnp)) continue;
    const isSupplyOrRef = classifyPowerOrGroundNet(clean) === 'VCC' || UNNAMED_REF_RAIL_RE.test(clean);
    if (!isSupplyOrRef) continue;
    if (!EXPLICIT_VOLTAGE_TOKEN_RE.test(clean)) {
      unnamed.add(clean);
    }
  }
  return Array.from(unnamed).sort();
}

export function computeSchematicAuditVerdict(params: {
  netlistError?: string;
  drcRequested: boolean;
  drcChecked: boolean;
  drcErrors: number;
  drcWarnings: number;
  bpHardIssues: number;
  electricalIntentErrors: number;
  electricalIntentWarnings: number;
  outOfSheet: number;
  overlaps: number;
  wireIntrusions: number;
  officialOverlaps: number;
  danglingPorts: number;
  danglingWireStubs: number;
  orphanWires: number;
  pinExitBends: number;
  unnamedVoltageRails: readonly string[];
}): { verdict: SchematicAuditVerdict; blockers: string[]; open_items: string[] } {
  const blockers: string[] = [];
  const openItems: string[] = [];

  if (params.netlistError) blockers.push(`网表采集失败: ${params.netlistError}`);
  if (params.drcRequested && !params.drcChecked) blockers.push('官方 DRC 请求执行但未成功返回结果');
  if (params.drcErrors > 0) blockers.push(`官方 DRC 存在 ${params.drcErrors} 项错误`);
  if (params.bpHardIssues > 0) blockers.push(`蓝图对账存在 ${params.bpHardIssues} 项硬差异（缺件/连线不符）`);
  if (params.electricalIntentErrors > 0) blockers.push(`自动电气扫描检出 ${params.electricalIntentErrors} 项硬件错误（E008~E011/I001）`);
  if (params.outOfSheet > 0) blockers.push(`存在 ${params.outOfSheet} 个模块超出图幅或压占标题栏`);
  if (params.overlaps > 0) blockers.push(`存在 ${params.overlaps} 对重叠模块`);
  if (params.wireIntrusions > 0) blockers.push(`存在 ${params.wireIntrusions} 处导线穿件本体`);
  if (params.officialOverlaps > 0) blockers.push(`官方叠压检查报出 ${params.officialOverlaps} 处器件叠压`);

  if (!params.drcRequested) openItems.push('本轮跳过了官方 DRC（run_drc=false）');
  if (params.drcWarnings > 0) openItems.push(`官方 DRC 存在 ${params.drcWarnings} 项警告待分诊`);
  if (params.electricalIntentWarnings > 0) openItems.push(`自动电气扫描存在 ${params.electricalIntentWarnings} 项告警（I002~I004）待确认`);
  if (params.danglingPorts > 0) openItems.push(`存在 ${params.danglingPorts} 个疑似悬空 NetPort`);
  if (params.danglingWireStubs > 0) openItems.push(`存在 ${params.danglingWireStubs} 处无终点悬空线尾`);
  if (params.orphanWires > 0) openItems.push(`存在 ${params.orphanWires} 根孤立废线`);
  if (params.pinExitBends > 0) openItems.push(`存在 ${params.pinExitBends} 处引脚脚尖急折/反折（S-22）待核对`);
  if (params.unnamedVoltageRails.length > 0) {
    openItems.push(`以下电源轨未在网名中标明电压值，需核实额定电压与降额: [${params.unnamedVoltageRails.join(', ')}]`);
  }

  const verdict: SchematicAuditVerdict =
    blockers.length > 0 ? 'incomplete' : openItems.length > 0 ? 'passed_with_open_items' : 'passed';
  return { verdict, blockers, open_items: openItems };
}

/**
 * Pure deterministic electrical-intent gate:
 * - E008: Two or more strict Output pins driving the same net (bus / driver contention).
 * - E009: Non-DNP 2-pin component has both pins shorted onto the exact same net.
 * - E010: Power supply rail directly shorted to GND (on component pins or co-located flags).
 * - E011: Optocoupler / digital isolator primary & secondary sides share the same GND net (isolation defeat).
 * - I001: Polarized LED anode or electrolytic/tantalum '+' pin wired directly to GND (polarity reversal; TVS/ESD/Zener exempt).
 * - I002: Multi-pin IC (>=6 pins) supply rail has zero decoupling capacitors bridging that rail to GND.
 * - I003: USB Type-C connector CC1/CC2 missing pulldown resistor to GND (and not routed to a PD IC).
 * - I004: Typical open-drain pin (nFAULT/INT/IRQ/SCL/SDA/PGOOD) missing pull-up to VCC, or MCU NRST left floating.
 */
export function analyzeElectricalIntent(
  netlist: ParsedNetlist,
  pinDirectionMap?: Map<string, string>,
  pageFlags?: readonly AuditPageFlagRecord[],
): ElectricalIntentIssue[] {
  const issues: ElectricalIntentIssue[] = [];
  const compByDes = new Map(netlist.components.map((c) => [c.designator.toUpperCase(), c]));

  // E008: Multiple strict OUTPUT drivers on the same net
  if (pinDirectionMap && pinDirectionMap.size > 0) {
    for (const [netName, netPins] of netlist.nets.entries()) {
      if (classifyPowerOrGroundNet(netName)) continue;
      const active = netPins.filter((p) => !p.dnp);
      const outputDrivers: string[] = [];
      for (const p of active) {
        const key = `${p.designator.toUpperCase()}.${p.pin.toUpperCase()}`;
        const dir = (pinDirectionMap.get(key) ?? '').trim().toUpperCase();
        if (dir === 'OUT' || dir === 'OUTPUT') {
          outputDrivers.push(`${p.designator}.${p.pin}${p.pinName ? `(${p.pinName})` : ''}`);
        }
      }
      if (outputDrivers.length >= 2) {
        issues.push({
          code: 'E008',
          severity: 'error',
          net: netName,
          refs: Array.from(new Set(outputDrivers.map((s) => s.split('.')[0]))),
          detail: `多输出驱动冲突 (E008): 网络 "${netName}" 同时接了 ${outputDrivers.length} 个 OUTPUT 引脚 [${outputDrivers.join(', ')}]，可能造成输出对撼短路！请核对引脚方向或增加隔离/缓冲`,
        });
      }
    }
  }

  // I001: LED anode or polarized capacitor '+' tied directly to GND (exempting TVS/ESD/Zener/Schottky clamps)
  const seenI001 = new Set<string>();
  for (const [netName, netPins] of netlist.nets.entries()) {
    if (!GROUND_NET_RE.test(netName.trim())) continue;
    for (const p of netPins) {
      if (p.dnp) continue;
      const desUp = p.designator.toUpperCase();
      if (seenI001.has(desUp)) continue;
      const comp = compByDes.get(desUp);
      const descHay = `${desUp} ${comp?.part ?? ''} ${comp?.value ?? ''} ${comp?.description ?? ''}`;
      if (SHUNT_CLAMP_DIODE_RE.test(descHay)) continue;

      const pinNameClean = p.pinName.trim();
      const isLed = /^LED\d+$/i.test(desUp) || (/^D\d+$/i.test(desUp) && LED_PART_RE.test(descHay));
      if (isLed && ANODE_OR_POS_PIN_RE.test(pinNameClean)) {
        seenI001.add(desUp);
        issues.push({
          code: 'I001',
          severity: 'error',
          net: netName,
          refs: [p.designator],
          detail: `极性反接疑点 (I001): 发光二极管 ${p.designator} 的阳极引脚 ${p.pin}(${pinNameClean}) 直接接在了地网 "${netName}" 上，请核对是否接反！`,
        });
        continue;
      }

      const isCap = /^C\d+$/i.test(desUp);
      if (
        isCap &&
        (pinNameClean === '+' ||
          (POLARIZED_CAP_RE.test(descHay) && ANODE_OR_POS_PIN_RE.test(pinNameClean)))
      ) {
        seenI001.add(desUp);
        issues.push({
          code: 'I001',
          severity: 'error',
          net: netName,
          refs: [p.designator],
          detail: `极性反接疑点 (I001): 有极性电容 ${p.designator} 的正极引脚 ${p.pin}(${pinNameClean}) 直接接在了地网 "${netName}" 上，请核对是否接反！`,
        });
      }
    }
  }

  // I002: Multi-pin IC (>=6 pins) power rail missing any decoupling capacitor to GND
  const decoupledPowerNets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^C\d+$/i.test(comp.designator)) continue;
    const nets = comp.pins.map((p) => p.net.trim()).filter(Boolean);
    const hasGnd = nets.some((n) => GROUND_NET_RE.test(n) || classifyPowerOrGroundNet(n) === 'GND');
    if (!hasGnd) continue;
    for (const n of nets) {
      if (classifyPowerOrGroundNet(n) === 'VCC') {
        decoupledPowerNets.add(n.toUpperCase());
      }
    }
  }

  const missingDecouplingByNet = new Map<string, string[]>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^U\d+$/i.test(comp.designator) || comp.pins.length < 6) continue;
    for (const p of comp.pins) {
      const net = p.net.trim();
      if (!net || classifyPowerOrGroundNet(net) !== 'VCC') continue;
      if (!IC_SUPPLY_PIN_RE.test(p.name.trim())) continue;
      if (!decoupledPowerNets.has(net.toUpperCase())) {
        const list = missingDecouplingByNet.get(net) ?? [];
        if (!list.includes(comp.designator)) list.push(comp.designator);
        missingDecouplingByNet.set(net, list);
      }
    }
  }
  for (const [netName, icRefs] of missingDecouplingByNet.entries()) {
    issues.push({
      code: 'I002',
      severity: 'warning',
      net: netName,
      refs: icRefs,
      detail: `IC 电源轨缺去耦电容 (I002): 供电网络 "${netName}" 给 [${icRefs.join(', ')}] 供电，但未检出跨接在该电源轨与 GND 之间的去耦电容`,
    });
  }

  // E009: Non-DNP 2-pin component has both pins shorted onto the exact same net
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length !== 2) continue;
    const des = comp.designator.trim();
    const descHay = `${des} ${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    if (TWO_PIN_SHORT_EXEMPT_REF_RE.test(des) || TWO_PIN_SHORT_EXEMPT_PART_RE.test(descHay)) continue;
    const n0 = comp.pins[0].net.trim();
    const n1 = comp.pins[1].net.trim();
    if (n0 && n1 && n0.toUpperCase() === n1.toUpperCase()) {
      issues.push({
        code: 'E009',
        severity: 'error',
        net: n0,
        refs: [des],
        detail: `二端器件自短接 (E009): ${des} 的两个引脚 (${comp.pins[0].number}, ${comp.pins[1].number}) 均连在了同一网络 "${n0}" 上，请核对连线或网络名！`,
      });
    }
  }

  // E010: Direct power-to-ground short (on same component's supply+ground pins, or co-located/same-net VCC & GND flags)
  const seenE010Nets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length < 2) continue;
    const supplyNets = new Map<string, string[]>();
    const gndNets = new Map<string, string[]>();
    for (const p of comp.pins) {
      const net = p.net.trim();
      const pn = p.name.trim();
      if (!net || !pn) continue;
      const nUp = net.toUpperCase();
      if (IC_SUPPLY_PIN_RE.test(pn)) {
        const arr = supplyNets.get(nUp) ?? [];
        arr.push(`${p.number}(${pn})`);
        supplyNets.set(nUp, arr);
      } else if (STRICT_GND_PIN_RE.test(pn)) {
        const arr = gndNets.get(nUp) ?? [];
        arr.push(`${p.number}(${pn})`);
        gndNets.set(nUp, arr);
      }
    }
    for (const [nUp, sPins] of supplyNets.entries()) {
      const gPins = gndNets.get(nUp);
      if (!gPins) continue;
      if (seenE010Nets.has(`${comp.designator.toUpperCase()}:${nUp}`)) continue;
      seenE010Nets.add(`${comp.designator.toUpperCase()}:${nUp}`);
      issues.push({
        code: 'E010',
        severity: 'error',
        net: nUp,
        refs: [comp.designator],
        detail: `电源与地直接短接 (E010): 器件 ${comp.designator} 的供电引脚 [${sPins.join(', ')}] 与接地引脚 [${gPins.join(', ')}] 连在同一网络 "${nUp}" 上！`,
      });
    }
  }
  if (pageFlags && pageFlags.length >= 2) {
    const vccFlags = pageFlags.filter((f) => f.kind === 'VCC');
    const gndFlags = pageFlags.filter((f) => f.kind === 'GND' || f.kind === 'AGND' || f.kind === 'PGND');
    for (const vf of vccFlags) {
      for (const gf of gndFlags) {
        const sameSpot = Math.abs(vf.x - gf.x) <= 1 && Math.abs(vf.y - gf.y) <= 1;
        const sameNet = Boolean(vf.net && gf.net && vf.net.trim().toUpperCase() === gf.net.trim().toUpperCase());
        if (!sameSpot && !sameNet) continue;
        const key = `FLAG:${vf.net.toUpperCase()}:${gf.net.toUpperCase()}:${roundHalf(vf.x)},${roundHalf(vf.y)}`;
        if (seenE010Nets.has(key)) continue;
        seenE010Nets.add(key);
        issues.push({
          code: 'E010',
          severity: 'error',
          net: vf.net || gf.net,
          refs: [],
          detail: `电源与地旗标短接 (E010): 电源旗标 "${vf.net || 'VCC'}" 与地旗标 "${gf.net || gf.kind}" ${sameSpot ? `重合于 (${roundHalf(vf.x)},${roundHalf(vf.y)})` : '绑定至同一网络'}，将导致电源对地短路！`,
        });
      }
    }
  }

  // E011: Optocoupler / digital isolator primary & secondary sides share the same GND net
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length < 4) continue;
    const des = comp.designator.trim();
    const descHay = `${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    const hasOptoPinNames =
      comp.pins.some((p) => /^(?:A|ANODE|LED_?A)$/i.test(p.name.trim())) &&
      comp.pins.some((p) => /^(?:C|COL|COLLECTOR|E|EMIT|EMITTER)$/i.test(p.name.trim()));
    const isOptoOrIso = OPTO_ISOLATOR_RE.test(descHay) || (comp.pins.length === 4 && /^(?:U|OC|OP|ISO)\d+$/i.test(des) && hasOptoPinNames);
    if (!isOptoOrIso) continue;

    const priGnds = new Set<string>();
    const secGnds = new Set<string>();
    for (const p of comp.pins) {
      const net = p.net.trim();
      if (!net || !isGroundNetName(net)) continue;
      const pn = p.name.trim();
      const num = p.number.trim();
      const isPri = OPTO_PRI_PIN_RE.test(pn) || (comp.pins.length === 4 && (num === '1' || num === '2'));
      const isSec = OPTO_SEC_PIN_RE.test(pn) || (comp.pins.length === 4 && (num === '3' || num === '4'));
      if (isPri && !isSec) priGnds.add(net.toUpperCase());
      else if (isSec && !isPri) secGnds.add(net.toUpperCase());
    }
    for (const sharedGnd of priGnds) {
      if (secGnds.has(sharedGnd)) {
        issues.push({
          code: 'E011',
          severity: 'error',
          net: sharedGnd,
          refs: [des],
          detail: `隔离器件原副边共地 (E011): 光耦/隔离器 ${des} 的原边与副边共同接到了同一个地网 "${sharedGnd}"，隔离失效！请确认是否误用同一地符号。`,
        });
      }
    }
  }

  // Helper: check if a resistor on `netName` bridges to GND or VCC
  const netHasResistorTo = (netName: string, targetKind: 'GND' | 'VCC'): boolean => {
    const netUp = netName.trim().toUpperCase();
    const netPins = netlist.nets.get(netName) ?? Array.from(netlist.nets.entries()).find(([k]) => k.trim().toUpperCase() === netUp)?.[1];
    if (!netPins) return false;
    for (const np of netPins) {
      if (np.dnp) continue;
      const peer = compByDes.get(np.designator.toUpperCase());
      if (!peer || peer.dnp) continue;
      if (!/^(?:R|RN|RP)\d+$/i.test(peer.designator)) continue;
      for (const op of peer.pins) {
        const on = op.net.trim();
        if (!on || on.toUpperCase() === netUp) continue;
        if (targetKind === 'GND' && isGroundNetName(on)) return true;
        if (targetKind === 'VCC' && classifyPowerOrGroundNet(on) === 'VCC') return true;
      }
    }
    return false;
  };

  // I003: USB Type-C CC1/CC2 missing pulldown resistor to GND (and not routed to an active PD/USB IC)
  for (const comp of netlist.components) {
    if (comp.dnp) continue;
    const des = comp.designator.trim();
    const descHay = `${des} ${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    const ccPins = comp.pins.filter((p) => TYPEC_CC_PIN_RE.test(p.name.trim()));
    if (ccPins.length === 0) continue;
    if (!/^(?:J|USB|CN|CON|P)\d+$/i.test(des) && !TYPEC_CONN_RE.test(descHay)) continue;

    const badCcPins: string[] = [];
    for (const cp of ccPins) {
      const net = cp.net.trim();
      if (!net) {
        badCcPins.push(`${cp.number}(${cp.name.trim()})[悬空]`);
        continue;
      }
      if (netHasResistorTo(net, 'GND')) continue;
      const netPins = netlist.nets.get(net) ?? [];
      const hasPdOrControllerIc = netPins.some((np) => !np.dnp && np.designator.toUpperCase() !== des.toUpperCase() && /^U\d+$/i.test(np.designator));
      if (!hasPdOrControllerIc) {
        badCcPins.push(`${cp.number}(${cp.name.trim()})->${net}`);
      }
    }
    if (badCcPins.length > 0) {
      issues.push({
        code: 'I003',
        severity: 'warning',
        refs: [des],
        detail: `Type-C CC 脚缺下拉 (I003): ${des} 的 [${badCcPins.join(', ')}] 未检测到对 GND 下拉电阻（如 5.1kΩ）也未接入 PD 控制芯片，C-to-C 线供电可能无法出 5V！`,
      });
    }
  }

  // I004: Typical open-drain pins missing pull-up to VCC, or MCU NRST left floating
  const seenOpenDrainNets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^U\d+$/i.test(comp.designator) || comp.pins.length < 4) continue;
    const des = comp.designator.trim();
    for (const p of comp.pins) {
      const pn = p.name.trim();
      const net = p.net.trim();
      if (!pn) continue;

      if (comp.pins.length >= 16 && MCU_NRST_PIN_RE.test(pn)) {
        const netPins = net ? (netlist.nets.get(net) ?? []).filter((x) => !x.dnp) : [];
        if (!net || netPins.length <= 1) {
          issues.push({
            code: 'I004',
            severity: 'warning',
            ...(net ? { net } : {}),
            refs: [des],
            detail: `MCU 复位脚悬空 (I004): ${des}.${p.number}(${pn}) 未连接外部上拉/去耦/复位电路，请核实芯片是否内置复位电路或有意留空。`,
          });
        }
        continue;
      }

      if (!net || !OPEN_DRAIN_PIN_RE.test(pn)) continue;
      if (classifyPowerOrGroundNet(net) || isGroundNetName(net)) continue;
      const nUp = net.toUpperCase();
      if (seenOpenDrainNets.has(nUp)) continue;
      const netPins = (netlist.nets.get(net) ?? []).filter((x) => !x.dnp);
      if (netPins.length < 2) continue;
      if (!netHasResistorTo(net, 'VCC')) {
        seenOpenDrainNets.add(nUp);
        issues.push({
          code: 'I004',
          severity: 'warning',
          net,
          refs: Array.from(new Set(netPins.map((x) => x.designator))),
          detail: `开漏/I2C 引脚缺上拉电阻 (I004): 网络 "${net}"（含 ${des}.${p.number} ${pn}）未检测到对电源轨的上拉电阻（若确认依赖 MCU 内部上拉或外部模块上拉可忽略）。`,
        });
      }
    }
  }

  return issues;
}

export interface AuditSchematicInput {
  scope?: 'page' | 'project';
  page?: string;
  grid?: 'auto' | 5 | 10;
  compare_blueprints?: boolean;
  run_drc?: boolean;
  /** Optional toggle for `Draft-Judge` (SchCriticGNN v3) readability & Top-K worst component scoring (default: true; degrades silently when ORT is unavailable) */
  use_draft_judge?: boolean;
  cwd?: string;
}

export function buildDraftJudgePageInput(
  pageData: CollectedPagePrimitives,
  parsedNetlist: ParsedNetlist | null,
): DraftJudgePageInput {
  const rawByPid = new Map<string, Record<string, unknown>>();
  for (const rc of pageData.rawComps) {
    const pid = str(rc.primitiveId);
    if (pid) rawByPid.set(pid, rc);
  }
  const pinsByPid = new Map<string, PinLocation[]>();
  const pinsByRef = new Map<string, PinLocation[]>();
  for (const p of pageData.allPins) {
    if (p.primitiveId) {
      const arr = pinsByPid.get(p.primitiveId) ?? [];
      arr.push(p);
      pinsByPid.set(p.primitiveId, arr);
    }
    const rKey = p.designator.toUpperCase();
    if (rKey) {
      const arr = pinsByRef.get(rKey) ?? [];
      arr.push(p);
      pinsByRef.set(rKey, arr);
    }
  }
  const nlCompByRef = new Map<string, { value?: string; part?: string }>();
  if (parsedNetlist) {
    for (const c of parsedNetlist.components) {
      nlCompByRef.set(c.designator.toUpperCase(), { value: c.value, part: c.part });
    }
  }

  const components: DraftJudgeComponentInput[] = pageData.obstacles.map((ob) => {
    const rc = rawByPid.get(ob.primitiveId);
    const nlInfo = nlCompByRef.get(ob.ref.toUpperCase());
    const compSub = rc?.component && typeof rc.component === 'object' ? (rc.component as Record<string, unknown>) : undefined;
    const rawPins = pinsByPid.get(ob.primitiveId) ?? pinsByRef.get(ob.ref.toUpperCase()) ?? [];
    return {
      ref: ob.ref,
      value: nlInfo?.value || str(rc?.value) || str(compSub?.name) || str(rc?.name),
      libId: nlInfo?.part || str(compSub?.name) || str(rc?.name),
      x: ob.x,
      y: ob.y,
      bodyBBox: ob.bodyBBox,
      fullBBox: ob.fullBBox,
      pins: rawPins.map((p) => ({
        designator: ob.ref,
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: p.x,
        y: p.y,
        rotation: p.rotation,
      })),
    };
  });

  return {
    components,
    wires: pageData.wires.map((w) => ({ net: w.net, segments: w.segments })),
    flagsAndPorts: pageData.flagsAndPorts.map((fp) => ({
      kind: fp.kind,
      net: fp.net,
      x: fp.x,
      y: fp.y,
      rotation: fp.rotation,
      componentName: fp.componentName,
      textBBox: fp.bbox,
    })),
    standaloneLabels: pageData.standaloneNetLabels.map((lb) => ({
      x: lb.x,
      y: lb.y,
      text: lb.text,
      bbox: estimateSchematicTextBBox(lb.x, lb.y, lb.text, 10),
    })),
    ...(parsedNetlist ? { netPins: parsedNetlist.nets } : {}),
  };
}

export async function auditSchematic(bridge: EdaBridge, input: AuditSchematicInput = {}) {
  const scope = input.scope === 'project' ? 'project' : 'page';
  const gridMode: 'auto' | 5 | 10 = input.grid === 5 || input.grid === 10 ? input.grid : 'auto';
  const compareBlueprints = input.compare_blueprints !== false;
  const shouldRunDrc = input.run_drc !== false;

  // Always load workspace blueprints so discoverClusters keeps stable module grouping
  // even when compare_blueprints=false (which only skips blueprint vs netlist diffing).
  const blueprints = await loadWorkspaceBlueprints(input.cwd);

  // Remember original active tab so we can restore it after scanning multiple pages
  let originalDocUuid = '';
  try {
    const curDoc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 5000)) as
      | Record<string, unknown>
      | undefined;
    originalDocUuid = str(curDoc?.uuid);
  } catch {
    /* ignore */
  }

  const pageReports: Array<{
    page: string;
    page_uuid: string;
    geometry: ReturnType<typeof inspectPageGeometry>;
    draft_judge?: DraftJudgeReport;
  }> = [];
  const collectedPages: CollectedPagePrimitives[] = [];

  // Track NetPorts across visited pages for cross-page orphan port detection
  const portOccurrences = new Map<
    string,
    Array<{ page: string; direction: string; primitiveId: string; x: number; y: number }>
  >();

  try {
    if (scope === 'page') {
      const target = await ensureTargetSchematicPage(bridge, input.page);
      if (!target.ok) return { ok: false, error: target.error };
      const pageData = await collectFullPagePrimitives(
        bridge,
        target.pageInfo ?? null,
        target.pageName || 'CurrentPage',
        target.pageUuid || '',
      );
      const discovery = discoverClusters({
        obstacles: pageData.obstacles,
        pins: pageData.allPins,
        wires: pageData.wires,
        flagsAndPorts: pageData.flagsAndPorts,
        rectangles: pageData.rectangles,
        texts: pageData.texts,
        polygons: pageData.polygons,
        blueprintModules: blueprints,
      });
      for (const fp of pageData.flagsAndPorts) {
        if (fp.kind !== 'netport' || !fp.net) continue;
        const key = fp.net.toUpperCase();
        const arr = portOccurrences.get(key) ?? [];
        arr.push({
          page: pageData.pageName,
          direction: fp.direction ?? 'BI',
          primitiveId: fp.primitiveId,
          x: fp.x,
          y: fp.y,
        });
        portOccurrences.set(key, arr);
      }
      collectedPages.push(pageData);
      pageReports.push({
        page: pageData.pageName,
        page_uuid: pageData.pageUuid,
        geometry: inspectPageGeometry(pageData, discovery, gridMode),
      });
    } else {
      // Project scope: visit all schematic pages cleanly
      const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
        | Array<Record<string, unknown>>
        | undefined;
      const pages = Array.isArray(rawPages) ? rawPages : [];
      if (pages.length === 0) {
        return { ok: false, error: '当前工程未找到任何原理图页' };
      }

      for (const pInfo of pages) {
        const pUuid = str(pInfo.uuid);
        const pName = str(pInfo.name) || pUuid;
        const sw = await ensureTargetSchematicPage(bridge, pUuid || pName);
        if (!sw.ok) continue;
        const pageData = await collectFullPagePrimitives(bridge, pInfo, pName, pUuid);
        const discovery = discoverClusters({
          obstacles: pageData.obstacles,
          pins: pageData.allPins,
          wires: pageData.wires,
          flagsAndPorts: pageData.flagsAndPorts,
          rectangles: pageData.rectangles,
          texts: pageData.texts,
          polygons: pageData.polygons,
          blueprintModules: blueprints,
        });
        for (const fp of pageData.flagsAndPorts) {
          if (fp.kind !== 'netport' || !fp.net) continue;
          const key = fp.net.toUpperCase();
          const arr = portOccurrences.get(key) ?? [];
          arr.push({
            page: pageData.pageName,
            direction: fp.direction ?? 'BI',
            primitiveId: fp.primitiveId,
            x: fp.x,
            y: fp.y,
          });
          portOccurrences.set(key, arr);
        }
        collectedPages.push(pageData);
        pageReports.push({
          page: pageData.pageName,
          page_uuid: pageData.pageUuid,
          geometry: inspectPageGeometry(pageData, discovery, gridMode),
        });
      }
    }
  } finally {
    if (originalDocUuid && scope === 'project') {
      try {
        await bridge.callEda('dmt_EditorControl.openDocument', [originalDocUuid], 8000);
      } catch {
        /* non-fatal */
      }
    }
  }

  // Electrical checks: global parsed netlist + DRC + blueprint diff + electrical intent gates (E008/I001/I002)
  let parsedNetlist: ParsedNetlist | null = null;
  let netlistError: string | undefined;
  try {
    parsedNetlist = await getParsedNetlist(bridge, true);
  } catch (err) {
    netlistError = err instanceof Error ? err.message : String(err);
  }

  const drc = shouldRunDrc ? await runDrcCheck(bridge, { strict: true }) : undefined;

  const singlePinNets: Array<{ net: string; pin: string; suggestion?: string }> = [];
  const allNetNames = parsedNetlist ? Array.from(parsedNetlist.nets.keys()) : [];
  if (parsedNetlist) {
    for (const [netName, netPins] of parsedNetlist.nets.entries()) {
      if (AUTO_NET_RE.test(netName)) continue;
      if (INTENTIONAL_SINGLE_PIN_RE.test(netName)) continue;
      const activePins = netPins.filter((p) => !p.dnp);
      if (activePins.length === 1) {
        const only = activePins[0];
        if (INTENTIONAL_SINGLE_PIN_RE.test(only.pinName)) continue;
        singlePinNets.push({
          net: netName,
          pin: `${only.designator}.${only.pin}${only.pinName ? `(${only.pinName})` : ''}`,
          suggestion: findSimilarNetName(netName, allNetNames, 2),
        });
      }
    }
  }

  // Dangling NetPorts (only check globally or warn clearly when scope === 'project'; on 'page' check against full netlist!)
  const danglingPorts: Array<{
    net: string;
    page: string;
    direction: string;
    suggestion?: string;
  }> = [];
  for (const [netUp, occs] of portOccurrences.entries()) {
    if (occs.length === 1) {
      // On single-page scope, verify against full-project netlist: if net has >= 2 pins across project, it's NOT dangling!
      const livePins = parsedNetlist
        ? Array.from(parsedNetlist.nets.entries()).find(([n]) => n.toUpperCase() === netUp)?.[1]
        : undefined;
      const activeCount = livePins ? livePins.filter((p) => !p.dnp).length : 0;
      if (scope === 'project' || activeCount <= 1) {
        danglingPorts.push({
          net: netUp,
          page: occs[0].page,
          direction: occs[0].direction,
          suggestion: findSimilarNetName(netUp, allNetNames, 2),
        });
      }
    }
  }

  let blueprintsToCheck = blueprints;
  let skippedOtherPageModules: string[] = [];
  if (scope === 'page' && pageReports.length === 1 && blueprints.length > 0) {
    const pageRefs = new Set(
      pageReports[0].geometry.clusters.flatMap((c) => c.refs.map((r) => r.toUpperCase())),
    );
    const pageNameLow = pageReports[0].page.toLowerCase();
    const onPage = blueprints.filter(
      (bp) =>
        bp.refs.some((r) => pageRefs.has(r.toUpperCase())) ||
        (pageNameLow && bp.module.toLowerCase().includes(pageNameLow)),
    );
    if (onPage.length > 0) {
      blueprintsToCheck = onPage;
      const onPageIds = new Set(onPage.map((b) => b.taskId));
      skippedOtherPageModules = blueprints
        .filter((b) => !onPageIds.has(b.taskId))
        .map((b) => b.taskId);
    }
  }

  const blueprintDiff =
    compareBlueprints && parsedNetlist && blueprintsToCheck.length > 0
      ? {
          ...compareBlueprintsWithNetlist(blueprintsToCheck, parsedNetlist),
          ...(skippedOtherPageModules.length > 0
            ? { skipped_other_page_modules: skippedOtherPageModules }
            : {}),
        }
      : undefined;

  // Summarize key counts for crisp decision-making
  const totalOutOfSheet = pageReports.reduce((s, r) => s + r.geometry.out_of_sheet.length, 0);
  const totalOffGrid = pageReports.reduce((s, r) => s + r.geometry.off_grid.length, 0);
  const totalOverlaps = pageReports.reduce(
    (s, r) => s + r.geometry.cluster_spacing_issues.filter((x) => x.severity === 'overlap').length,
    0,
  );
  const totalOrphanWires = pageReports.reduce((s, r) => s + r.geometry.orphan_wire_ids.length, 0);
  const totalDanglingWireStubs = pageReports.reduce((s, r) => s + r.geometry.dangling_wire_stubs.length, 0);
  const totalWireIntrusions = pageReports.reduce((s, r) => s + r.geometry.wire_intrusion_issues.length, 0);
  const totalPinExitBends = pageReports.reduce((s, r) => s + r.geometry.pin_exit_bends_count, 0);
  const totalCrossingSites = pageReports.reduce((s, r) => s + r.geometry.wire_crossings.crossing_sites, 0);
  const totalWireSegments = pageReports.reduce((s, r) => s + r.geometry.wire_crossings.total_wire_segments, 0);
  const aggregateWireCrossings: WireCrossingStats = {
    crossing_sites: totalCrossingSites,
    total_wire_segments: totalWireSegments,
    crossing_ratio: totalWireSegments > 0 ? Number((totalCrossingSites / totalWireSegments).toFixed(4)) : 0,
  };
  const anyOverflow = pageReports.some((r) => r.geometry.sheet_overflow);

  const drcChecked = Boolean(drc && 'ok' in drc && drc.ok === true);
  const drcErrors = drc && 'error_count' in drc ? (drc.error_count ?? 0) : 0;
  const drcWarnings = drc && 'warning_count' in drc ? (drc.warning_count ?? 0) : 0;
  const bpHardIssues =
    (blueprintDiff?.missing_components.length ?? 0) + (blueprintDiff?.net_issues.length ?? 0);

  const pinDirectionMap = new Map<string, string>();
  const officialOverlaps: Array<{ page: string; overlaps: unknown[] }> = [];
  if (parsedNetlist) {
    // Opportunistically harvest official pin electrical directions (for E008) & official AABB overlaps via v4.1.91+ CLI APIs
    for (const pr of pageReports) {
      try {
        const srcId = await resolveSourcePageIdentity(bridge, pr.page);
        if (srcId) {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId: srcId.projectId,
                schematicName: srcId.schematicName,
                pageName: srcId.pageName,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            8000,
          )) as Record<string, unknown> | undefined;
          if (elemRes && elemRes.ok === true && Array.isArray(elemRes.value)) {
            const icComps = (elemRes.value as Array<Record<string, unknown>>).filter(
              (el) => str(el.type) === 'Component' && /^U\d+$/i.test(str(el.designator)),
            );
            await Promise.all(
              icComps.slice(0, 20).map(async (c) => {
                const pid = str(c.primitiveId);
                const des = str(c.designator).toUpperCase();
                if (!pid || !des) return;
                const pg = (await bridge.callEda(
                  'sch_SourcePin.getGeometry',
                  [
                    {
                      projectId: srcId.projectId,
                      schematicName: srcId.schematicName,
                      pageName: srcId.pageName,
                      primitiveId: pid,
                    },
                  ],
                  6000,
                )) as Record<string, unknown> | undefined;
                if (pg && pg.ok === true && Array.isArray(pg.value)) {
                  for (const pin of pg.value as Array<Record<string, unknown>>) {
                    const num = str(pin.pinNumber).toUpperCase();
                    const dir = str(pin.direction);
                    if (num && dir) pinDirectionMap.set(`${des}.${num}`, dir);
                  }
                }
              }),
            );
          }
        }
      } catch {
        // Older client or test mock without SourcePin.getGeometry — non-fatal
      }
    }
    try {
      const ov = (await bridge.callEda('sch_Document.checkComponentOverlaps', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (ov && Array.isArray(ov.overlaps) && ov.overlaps.length > 0) {
        officialOverlaps.push({
          page: pageReports[0]?.page ?? 'active',
          overlaps: ov.overlaps,
        });
      }
    } catch {
      // Older client or test mock without checkComponentOverlaps — non-fatal
    }
  }

  const allPageFlags: AuditPageFlagRecord[] = collectedPages.flatMap((pd) =>
    pd.flagsAndPorts
      .filter((fp) => fp.kind === 'netflag')
      .map((fp) => {
        const railKind = classifyPowerOrGroundNet(fp.net);
        const flagKind: AuditPageFlagRecord['kind'] =
          railKind === 'GND' || isGroundNetName(fp.net) || /gnd|vss/i.test(fp.componentName)
            ? 'GND'
            : railKind === 'VCC' || /power|vcc|vdd/i.test(fp.componentName)
              ? 'VCC'
              : 'NET';
        return {
          kind: flagKind,
          net: fp.net,
          x: fp.x,
          y: fp.y,
        };
      }),
  );
  const electricalIntentIssues = parsedNetlist
    ? analyzeElectricalIntent(parsedNetlist, pinDirectionMap, allPageFlags)
    : [];
  const electricalIntentErrors = electricalIntentIssues.filter((i) => i.severity === 'error').length;
  const electricalIntentWarnings = electricalIntentIssues.filter((i) => i.severity === 'warning').length;
  const unnamedVoltageRails = parsedNetlist ? detectUnnamedVoltagePowerRails(parsedNetlist) : [];
  const verdictInfo = computeSchematicAuditVerdict({
    netlistError,
    drcRequested: shouldRunDrc,
    drcChecked,
    drcErrors,
    drcWarnings,
    bpHardIssues,
    electricalIntentErrors,
    electricalIntentWarnings,
    outOfSheet: totalOutOfSheet,
    overlaps: totalOverlaps,
    wireIntrusions: totalWireIntrusions,
    officialOverlaps: officialOverlaps.length,
    danglingPorts: danglingPorts.length,
    danglingWireStubs: totalDanglingWireStubs,
    orphanWires: totalOrphanWires,
    pinExitBends: totalPinExitBends,
    unnamedVoltageRails,
  });

  // 挂载点 ④：按 BOM + 网名提取 ≤ 3 条针对性审图经验清单
  let lessonChecklist: Array<{ lesson_id: string; title: string; matched_by: string; check: string }> = [];
  if (parsedNetlist) {
    try {
      const nlComponents = parsedNetlist.components.map((c) => ({
        ref: c.designator,
        part: c.part || c.value,
        lcsc: c.lcsc,
      }));
      const nlNets: Record<string, string[]> = {};
      for (const [netName, pins] of parsedNetlist.nets.entries()) {
        nlNets[netName] = pins.map((p) => `${p.designator}.${p.pin}`);
      }
      lessonChecklist = getLessonSkillStore().matchAuditChecklist(
        { components: nlComponents, nets: nlNets },
        3,
      );
    } catch {
      lessonChecklist = [];
    }
  }

  // Optional `Draft-Judge` (SchCriticGNN v3) readability & Top-K worst component evaluation (graceful no-op when ORT unavailable)
  const useDraftJudge = input.use_draft_judge !== false;
  const pageJudgeReports: Array<{ page: string; report: DraftJudgeReport; alerts: DraftJudgeAlert[] }> = [];
  if (useDraftJudge && collectedPages.length > 0) {
    for (let i = 0; i < collectedPages.length; i++) {
      const pd = collectedPages[i];
      if (pd.obstacles.length === 0) continue;
      try {
        const judgeInput = buildDraftJudgePageInput(pd, parsedNetlist);
        const judge = await runDraftJudgeAdvisor(judgeInput, { topK: 5, minDefectProb: 0.12 });
        if (judge) {
          const alerts = translateDraftJudgeAlerts(judge, judgeInput, 0.58);
          if (pageReports[i]) pageReports[i].draft_judge = judge;
          pageJudgeReports.push({ page: pd.pageName, report: judge, alerts });
        }
      } catch {
        // Silent degradation to deterministic audit
      }
    }
  }
  const aggregateJudgeAlerts = pageJudgeReports
    .flatMap((x) => x.alerts.map((a) => ({ page: x.page, ...a })))
    .sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref))
    .slice(0, 8);
  const draftJudgeAggregate =
    pageJudgeReports.length > 0
      ? {
          model: 'Draft-Judge' as const,
          model_id: 'draft_judge' as const,
          pages_scored: pageJudgeReports.length,
          min_readability_score: Math.min(...pageJudgeReports.map((x) => x.report.readability_score)),
          mean_readability_score: Number(
            (
              pageJudgeReports.reduce((s, x) => s + x.report.readability_score, 0) /
              pageJudgeReports.length
            ).toFixed(4),
          ),
          min_readability_index: Math.min(...pageJudgeReports.map((x) => x.report.readability_index)),
          top_k_worst: pageJudgeReports
            .flatMap((x) => x.report.top_k_worst.map((w) => ({ page: x.page, ...w })))
            .sort((a, b) => b.defect_score - a.defect_score || a.ref.localeCompare(b.ref))
            .slice(0, 8),
          ...(aggregateJudgeAlerts.length > 0 ? { alerts: aggregateJudgeAlerts } : {}),
        }
      : undefined;

  const recommendedTidyOps: string[] = [];
  if (totalOutOfSheet > 0 || totalOverlaps > 0) recommendedTidyOps.push('home_to_sheet');
  if (totalOverlaps > 0) recommendedTidyOps.push('reflow_modules');
  if (totalOffGrid > 0) recommendedTidyOps.push('snap_grid');
  if (totalOrphanWires > 0) recommendedTidyOps.push('clean_orphan_wires');
  if (pageReports.some((r) => r.geometry.clusters.some((c) => !c.has_frame))) {
    recommendedTidyOps.push('sync_frames');
  }

  return {
    ok: true,
    scope,
    pages_audited: pageReports.length,
    summary: {
      audit_verdict: verdictInfo.verdict,
      ...(verdictInfo.blockers.length > 0 ? { blockers: verdictInfo.blockers } : {}),
      ...(verdictInfo.open_items.length > 0 ? { open_items: verdictInfo.open_items } : {}),
      drc_errors: drcErrors,
      drc_warnings: drcWarnings,
      blueprint_hard_issues: bpHardIssues,
      dangling_ports: danglingPorts.length,
      single_pin_nets: singlePinNets.length,
      out_of_sheet_clusters: totalOutOfSheet,
      off_grid_clusters: totalOffGrid,
      overlapping_cluster_pairs: totalOverlaps,
      orphan_wires: totalOrphanWires,
      dangling_wire_stubs: totalDanglingWireStubs,
      wire_intrusion_issues: totalWireIntrusions,
      pin_exit_bends: totalPinExitBends,
      wire_crossings: aggregateWireCrossings,
      electrical_intent_errors: electricalIntentErrors,
      electrical_intent_warnings: electricalIntentWarnings,
      ...(unnamedVoltageRails.length > 0 ? { unnamed_voltage_rails: unnamedVoltageRails } : {}),
      sheet_overflow: anyOverflow,
      recommended_tidy_ops: recommendedTidyOps,
      ...(draftJudgeAggregate ? { draft_judge_readability_score: draftJudgeAggregate.min_readability_score } : {}),
    },
    ...(draftJudgeAggregate ? { draft_judge: draftJudgeAggregate } : {}),
    pages: pageReports,
    electrical: {
      ...(netlistError ? { netlist_error: netlistError } : {}),
      drc,
      dangling_ports: danglingPorts,
      single_pin_nets: singlePinNets.slice(0, 40),
      ...(unnamedVoltageRails.length > 0 ? { unnamed_voltage_rails: unnamedVoltageRails } : {}),
      ...(electricalIntentIssues.length > 0 ? { electrical_intent_issues: electricalIntentIssues } : {}),
      ...(lessonChecklist.length > 0 ? { lesson_checklist: lessonChecklist } : {}),
      ...(officialOverlaps.length > 0 ? { official_overlaps: officialOverlaps } : {}),
      ...(blueprintDiff ? { blueprint_diff: blueprintDiff } : {}),
    },
  };
}
