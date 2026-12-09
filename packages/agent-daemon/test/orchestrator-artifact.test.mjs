import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { submitModuleArtifact, savePlanFiles } from '../dist/tools/workflowService.js';

test('orchestrator submit_artifact patches circuit.yaml / design.md with electrical validation while preserving task status', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-orch-artifact-'));
  try {
    // 1. Seed plan.yaml with T1-power in selection_locked state
    const planYaml = `
project: "Test"
version: 1
tasks:
  - id: T1-power
    title: "Power"
    status: selection_locked
    in_scope: ["D1"]
    out_of_scope: []
    depends_on: []
    canvas_region:
      x: 100
      y: 200
      width: 600
      height: 500
`;
    const planRes = await savePlanFiles(tmpDir, { plan_yaml: planYaml, plan_md: '# Plan\n' });
    assert.equal(planRes.ok, true);

    // 2. Empty payload must fail cleanly
    const emptyRes = await submitModuleArtifact(tmpDir, {
      task_id: 'T1-power',
      role: 'orchestrator',
      summary: 'noop',
    });
    assert.equal(emptyRes.ok, false);

    // 3. Invalid circuit.yaml (shorted pin across two nets) must be rejected before writing
    const badYaml = `
task_id: "T1-power"
module: "Power"
components:
  - ref: D1
    part: "1N4148W"
    pkg: "SOD-123"
    pins:
      "1": "A"
      "2": "K"
nets:
  VDD_3V3: ["D1.1"]
  VBAT: ["D1.1", "D1.2"]
ports: []
`;
    const badRes = await submitModuleArtifact(tmpDir, {
      task_id: 'T1-power',
      role: 'orchestrator',
      summary: 'bad patch',
      circuit_yaml: badYaml,
    });
    assert.equal(badRes.ok, false);
    assert.ok(Array.isArray(badRes.validation_errors) && badRes.validation_errors.length > 0);

    // 4. Valid D1 polarity flip + design.md update succeeds and keeps status === selection_locked
    const goodYaml = `
task_id: "T1-power"
module: "Power"
components:
  - ref: D1
    part: "1N4148W"
    pkg: "SOD-123"
    pins:
      "1": "A"
      "2": "K"
nets:
  VDD_3V3: ["D1.2"]
  VBAT: ["D1.1"]
ports:
  - name: "VDD_3V3"
    dir: "power"
  - name: "VBAT"
    dir: "power"
`;
    const okRes = await submitModuleArtifact(tmpDir, {
      task_id: 'T1-power',
      role: 'orchestrator',
      summary: '反转 D1 极性',
      circuit_yaml: goodYaml,
      design_md: '# T1-power\n\nD1 阳极接 VBAT，阴极接 VDD_3V3。\n',
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.updated_files, ['circuit.yaml', 'design.md']);

    const savedCircuit = await fs.readFile(path.join(tmpDir, '.eda-agent', 'modules', 'T1-power', 'circuit.yaml'), 'utf8');
    assert.match(savedCircuit, /D1\.2/);
    const savedPlan = await fs.readFile(path.join(tmpDir, '.eda-agent', 'plan.yaml'), 'utf8');
    assert.match(savedPlan, /status: selection_locked/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('selection submit_artifact normalizes harmless port dir synonyms (output/input/BI/power_out) & scalar refs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-sel-coerce-'));
  try {
    const yamlWithAliases = `
task_id: "T1-usb-power"
module: "USB Type-C 输入与 3.3V 电源模块"
plan_changes: null
components:
  - ref: U1
    part: "ME6211C33M5G-N"
    pkg: SOT-23-5
    lcsc: C82942
    is_basic: "true"
    datasheet_refs: "p.4"
    pins:
      "1": "VIN"
      "2": "GND"
      "3": "EN"
      "5": "VOUT"
  - ref: R1
    value: 5.1k
    pkg: 0402
    pins:
      "1": "1"
      "2": "2"
nets:
  VBUS_5V: ["U1.1", "U1.3"]
  VDD_3V3: ["U1.5", "R1.1"]
  GND: ["U1.2", "R1.2"]
ports:
  - name: "VBUS_5V"
    dir: "power_in"
    spec: 5
  - name: "VDD_3V3"
    dir: "output"
    spec: "3.3V 500mA"
  - name: "USB_DP"
    dir: "BI"
  - name: "PWR_EN"
    dir: "INPUT"
  - name: "GND"
    dir: "PWR"
`;
    const res = await submitModuleArtifact(tmpDir, {
      task_id: 'T1-usb-power',
      role: 'selection',
      summary: '完成选型',
      circuit_yaml: yamlWithAliases,
    });
    assert.equal(res.ok, true, `expected ok=true, got error=${res.error}`);
    const saved = await fs.readFile(
      path.join(tmpDir, '.eda-agent', 'modules', 'T1-usb-power', 'circuit.yaml'),
      'utf8',
    );
    assert.match(saved, /name: VBUS_5V\n\s+dir: power/);
    assert.match(saved, /name: VDD_3V3\n\s+dir: out/);
    assert.match(saved, /name: USB_DP\n\s+dir: inout/);
    assert.match(saved, /name: PWR_EN\n\s+dir: in/);
    assert.match(saved, /name: GND\n\s+dir: power/);
    assert.match(saved, /pkg: "0402"|pkg: '0402'|pkg: 0402/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('savePlanFiles accepts empty {} or null canvas_region as undefined while still rejecting partial objects', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-plan-region-'));
  try {
    const planYaml = `
project: "555 呼吸流水灯"
version: 1
tasks:
  - id: T1-power
    title: "电源模块"
    canvas_region: {}
  - id: T2-clock
    title: "呼吸时钟"
    canvas_region: null
  - id: T3-led
    title: "流水灯阵列"
    canvas_region:
      x: 60
      y: 200
      width: 1045
      height: 560
`;
    const okRes = await savePlanFiles(tmpDir, { plan_yaml: planYaml, plan_md: '# Plan\n' });
    assert.equal(okRes.ok, true, `expected ok=true, got: ${okRes.error}`);
    assert.equal(okRes.plan?.tasks[0]?.canvas_region, undefined);
    assert.equal(okRes.plan?.tasks[1]?.canvas_region, undefined);
    assert.deepEqual(okRes.plan?.tasks[2]?.canvas_region, { x: 60, y: 200, width: 1045, height: 560 });

    const partialYaml = `
project: "555 呼吸流水灯"
version: 1
tasks:
  - id: T1-power
    title: "电源模块"
    canvas_region:
      x: 60
`;
    const badRes = await savePlanFiles(tmpDir, { plan_yaml: partialYaml, plan_md: '# Plan\n' });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error ?? '', /canvas_region\.y/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
