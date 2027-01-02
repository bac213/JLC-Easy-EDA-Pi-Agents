import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildRoutingPriorityPlan,
  classifyNetHeuristic,
  classifyNetRoutingPriority,
} from '../dist/pcb/briefStore.js';
import { planIncrementalNetConnections } from '../dist/pcb/block-first/patchBuilders.js';

function makePad(number, net, xMm, yMm, layer = 1) {
  const xNm = Math.round(xMm * 1e6);
  const yNm = Math.round(yMm * 1e6);
  return {
    number: String(number),
    name: String(number),
    net,
    layer,
    xNm,
    yNm,
    bounds: {
      minXNm: xNm - 200_000,
      maxXNm: xNm + 200_000,
      minYNm: yNm - 200_000,
      maxYNm: yNm + 200_000,
    },
  };
}

function makePart(ref, xMm, yMm, pins) {
  const xNm = Math.round(xMm * 1e6);
  const yNm = Math.round(yMm * 1e6);
  return {
    ref,
    name: ref,
    footprint: '0402',
    layer: 1,
    rotation: 0,
    xNm,
    yNm,
    fixed: false,
    addIntoBom: true,
    bounds: {
      minXNm: xNm - 1_000_000,
      maxXNm: xNm + 1_000_000,
      minYNm: yNm - 1_000_000,
      maxYNm: yNm + 1_000_000,
    },
    pins,
  };
}

describe('v34 multi-instance net routing priority & naming taxonomy', () => {
  test('1. classifies arbitrary multiple same-type nets cleanly into P0..P5 without false positives', () => {
    const boardNets = [
      // P0 RF/Antenna (multi-instance)
      'NFC1_ANT', 'NFC2_ANT', 'NFC_AC0', 'NFC_AC1', 'RF1_2G4', 'RF2_5G', 'BLE_ANT',
      // P0 Crystal / Ref clocks (multi-instance)
      'XTAL1_IN', 'XTAL1_OUT', 'XTAL2_32K_XI', 'XTAL2_32K_XO', 'MCLK', 'MCLK2',
      // P0 Explicit & paired diff pairs (multi-instance)
      'USB1_DP', 'USB1_DN', 'USB2_DP', 'USB2_DN',
      'CAN1_H', 'CAN1_L', 'CAN2_H', 'CAN2_L',
      'MIPI1_D0_P', 'MIPI1_D0_N', 'MIPI1_D1_P', 'MIPI1_D1_N',
      'RS485_1_A', 'RS485_1_B', 'RS485_2_A', 'RS485_2_B',
      'SERDES1_P', 'SERDES1_N',
      // P1 Switching hot-loops, High-Z analog/sense, Primary power (multi-instance)
      'BUCK1_SW', 'BUCK2_SW', 'DCDC1_LX', 'DCDC2_LX',
      'VBAT_SENSE', 'VBAT1_SENSE', 'VBAT2_SENSE', 'BUCK1_FB', 'BUCK2_VFB', 'ADC1_IN', 'ADC2_IN', 'NTC1', 'NTC2',
      'VBUS1_5V', 'VBUS2_5V', 'VBAT_RAW', 'VBAT_AAA',
      // P2 Logic power rails (multi-instance)
      'VSYS_3V0', 'VDD_3V3', 'VDD_1V8_CORE', 'AVDD_3V3', 'DVDD_1V2', 'A3V3',
      // P3 High-speed / parallel buses (multi-instance)
      'SPI1_SCK', 'SPI1_MOSI', 'SPI1_MISO', 'SPI2_SCK', 'SPI2_MOSI', 'SDIO1_D0', 'SDIO1_D1', 'I2S1_SD',
      // P4 Low-speed comm & control flags (must NOT trigger RF/power/diff!)
      'I2C1_SDA', 'I2C1_SCL', 'I2C2_SDA', 'I2C2_SCL', 'SENS_I2C_SDA',
      'UART1_TX', 'UART1_RX', 'UART2_TX', 'UART2_RX',
      'SWDIO', 'SWCLK', 'BUZZ_PWM', 'BUZZ_PWM_N',
      'RF24_EN', 'NFC_FD', 'NFC_LPD', 'VBUS_EN', 'VSYS_PG', 'RST_N', 'CS1_N', 'INT2_N', 'LBO_N',
      // P5 Grounds (multi-domain)
      'GND', 'AGND', 'PGND', 'GND_BAT',
    ];

    const plan = buildRoutingPriorityPlan(boardNets);
    const byTier = Object.fromEntries(plan.tiers.map((t) => [t.tier, t]));

    // Every single net must be preserved (zero collisions or drops across multiple instances!)
    const totalClassified = plan.tiers.reduce((acc, t) => acc + t.nets.length, 0);
    expect(totalClassified).toBe(boardNets.length);

    // P0: all RF, XTAL, and diff pairs (multiple instances retained & grouped!)
    for (const n of ['NFC1_ANT', 'NFC2_ANT', 'NFC_AC0', 'NFC_AC1', 'RF1_2G4', 'RF2_5G', 'XTAL1_IN', 'XTAL2_32K_XI', 'USB1_DP', 'USB2_DN', 'CAN1_H', 'CAN2_L', 'MIPI1_D0_P', 'MIPI1_D1_N', 'RS485_1_A', 'RS485_2_B', 'SERDES1_P', 'SERDES1_N']) {
      expect(byTier.P0.nets).toContain(n);
    }
    expect(byTier.P0.groups.USB1).toEqual(['USB1_DN', 'USB1_DP']);
    expect(byTier.P0.groups.USB2).toEqual(['USB2_DN', 'USB2_DP']);
    expect(byTier.P0.groups.CAN1).toEqual(['CAN1_H', 'CAN1_L']);
    expect(byTier.P0.groups.CAN2).toEqual(['CAN2_H', 'CAN2_L']);

    // P1: switching nodes, high-Z sense/FB, primary power rails
    for (const n of ['BUCK1_SW', 'BUCK2_SW', 'DCDC1_LX', 'VBAT_SENSE', 'VBAT1_SENSE', 'VBAT2_SENSE', 'BUCK1_FB', 'BUCK2_VFB', 'VBUS1_5V', 'VBUS2_5V', 'VBAT_RAW', 'VBAT_AAA']) {
      expect(byTier.P1.nets).toContain(n);
    }

    // P2: logic power rails
    for (const n of ['VSYS_3V0', 'VDD_3V3', 'VDD_1V8_CORE', 'AVDD_3V3', 'DVDD_1V2', 'A3V3']) {
      expect(byTier.P2.nets).toContain(n);
    }

    // P3: SPI1/SPI2/SDIO1
    for (const n of ['SPI1_SCK', 'SPI1_MOSI', 'SPI2_SCK', 'SDIO1_D0', 'SDIO1_D1']) {
      expect(byTier.P3.nets).toContain(n);
    }
    expect(byTier.P3.groups.SPI1?.length).toBe(3);
    expect(byTier.P3.groups.SPI2?.length).toBe(2);

    // P4: I2C1/I2C2, UART1/UART2, SWD, BUZZ_PWM_N, RF24_EN, NFC_FD, NFC_LPD, VBUS_EN, RST_N
    for (const n of ['I2C1_SDA', 'I2C1_SCL', 'I2C2_SDA', 'I2C2_SCL', 'SENS_I2C_SDA', 'UART1_TX', 'UART2_RX', 'SWDIO', 'SWCLK', 'BUZZ_PWM', 'BUZZ_PWM_N', 'RF24_EN', 'NFC_FD', 'NFC_LPD', 'VBUS_EN', 'VSYS_PG', 'RST_N', 'CS1_N', 'LBO_N']) {
      expect(byTier.P4.nets).toContain(n);
    }
    expect(byTier.P4.groups.I2C1).toEqual(['I2C1_SCL', 'I2C1_SDA']);
    expect(byTier.P4.groups.I2C2).toEqual(['I2C2_SCL', 'I2C2_SDA']);

    // P5: all grounds
    for (const n of ['GND', 'AGND', 'PGND', 'GND_BAT']) {
      expect(byTier.P5.nets).toContain(n);
    }

    // Backwards-compatibility spot checks
    expect(classifyNetHeuristic('MCLK').signal_class).toBe('clock');
    expect(classifyNetHeuristic('USB_DP').signal_class).toBe('diff_pair');
    expect(classifyNetHeuristic('A3V3').signal_class).toBe('power_rail');
    expect(classifyNetHeuristic('AGND').signal_class).toBe('power_gnd');
    expect(classifyNetHeuristic('BUZZ_PWM_N').signal_class).not.toBe('diff_pair');
    expect(classifyNetHeuristic('RST_N').signal_class).not.toBe('diff_pair');
  });

  test('2. pcb-brief metadata & priority_nets override regex fallback and map P0/P1 into Rust >=100 protected lane', () => {
    const customOverride = classifyNetRoutingPriority('CUSTOM_NET_A', {
      overridePriorityIndex: 0,
    });
    expect(customOverride.tier).toBe('P0');
    expect(customOverride.rustPriority).toBeGreaterThanOrEqual(150);
    expect(customOverride.source).toBe('override');

    const briefRf = classifyNetRoutingPriority('COIL_CUSTOM_FEED', {
      briefNet: { signal_class: 'rf', priority: 'critical' },
    });
    expect(briefRf.tier).toBe('P0');
    expect(briefRf.rustPriority).toBe(150);
    expect(briefRf.source).toBe('brief');

    const scene = {
      board: { minXNm: 0, maxXNm: 60_000_000, minYNm: -40_000_000, maxYNm: 0 },
      layers: [1, 2],
      parts: [
        makePart('U1', 10, -10, [
          makePad(1, 'NFC_ANT', 10, -10),
          makePad(2, 'NFC_AC0', 11, -10),
          makePad(3, 'VBAT_SENSE', 12, -10),
          makePad(4, 'VSYS_3V0', 13, -10),
          makePad(5, 'I2C1_SDA', 14, -10),
          makePad(6, 'I2C2_SDA', 15, -10),
          makePad(7, 'NFC_FD', 16, -10),
        ]),
        makePart('U2', 35, -20, [
          makePad(1, 'NFC_ANT', 35, -20),
          makePad(2, 'NFC_AC0', 36, -20),
          makePad(3, 'VBAT_SENSE', 37, -20),
          makePad(4, 'VSYS_3V0', 38, -20),
          makePad(5, 'I2C1_SDA', 39, -20),
          makePad(6, 'I2C2_SDA', 40, -20),
          makePad(7, 'NFC_FD', 41, -20),
        ]),
      ],
      tracks: [],
      obstacles: [],
      boardHoles: [],
    };

    const planned = planIncrementalNetConnections(
      scene,
      ['I2C1_SDA', 'I2C2_SDA', 'NFC_FD', 'VSYS_3V0', 'VBAT_SENSE', 'NFC_AC0', 'NFC_ANT'],
      {
        effectiveLayers: [1, 2],
        defaultWidthMm: 0.15,
        defaultClearanceMm: 0.15,
        usePowerSmartDefault: true,
      },
    );

    const prioByNet = Object.fromEntries(planned.connections.map((c) => [c.net, c.priority]));
    // P0/P1 enter Rust pipeline.rs protected fast-lane (>= 100)
    expect(prioByNet.NFC_ANT).toBeGreaterThanOrEqual(140);
    expect(prioByNet.NFC_AC0).toBeGreaterThanOrEqual(140);
    expect(prioByNet.VBAT_SENSE).toBeGreaterThanOrEqual(115);
    // P2 logic power > P4 low-speed I2C/control, both negotiable (< 100)
    expect(prioByNet.VSYS_3V0).toBeLessThan(100);
    expect(prioByNet.VSYS_3V0).toBeGreaterThan(prioByNet.I2C1_SDA);
    expect(prioByNet.I2C1_SDA).toBe(prioByNet.I2C2_SDA);
    expect(prioByNet.I2C1_SDA).toBeLessThan(50);
    expect(prioByNet.NFC_FD).toBeLessThan(50);
    expect(planned.routingPriorityPlan.ordered_non_gnd_nets.indexOf('NFC_ANT')).toBeLessThan(
      planned.routingPriorityPlan.ordered_non_gnd_nets.indexOf('I2C1_SDA'),
    );
  });

  test('3. SCH & PCB prompts and yaml-contracts carry synced multi-instance naming & P0->P5 priority rules', () => {
    const repoRoot = path.resolve(import.meta.dir, '../../..');
    const yamlContracts = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/lessons/yaml-contracts.md'), 'utf8');
    const orch = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/prompts/orchestrator.md'), 'utf8');
    const sel = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/prompts/selection.md'), 'utf8');
    const audit = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/prompts/audit.md'), 'utf8');
    const fp = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/prompts/pcb-floorplan.md'), 'utf8');
    const lay = fs.readFileSync(path.join(repoRoot, 'packages/agent-assets/prompts/pcb-layout.md'), 'utf8');

    expect(yamlContracts).toContain('多实例网络正则契约');
    expect(yamlContracts).toContain('USB<n>_DP/DN');
    expect(yamlContracts).toContain('I2C<n>_SDA/SCL');
    expect(orch).toContain('多实例规范');
    expect(sel).toContain('多实例正则契约');
    expect(audit).toContain('signal_class');
    expect(fp).toContain('电气走线优先级阶梯（P0 → P5');
    expect(fp).toContain('routing_priority_plan');
    expect(fp).toContain('priority_nets');
    expect(lay).toContain('走线优先级礼让意识（P0 → P4）');
  });
});
