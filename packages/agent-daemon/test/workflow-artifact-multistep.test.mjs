import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { submitModuleArtifact } from '../dist/tools/workflowService.js';

async function makeProjectDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-artifact-multistep-'));
  await fs.mkdir(path.join(dir, '.eda-agent'), { recursive: true });
  await fs.writeFile(
    path.join(dir, '.eda-agent', 'plan.yaml'),
    [
      'project: RadioTest',
      'summary: test',
      'power_rails:',
      '  - name: VDD_3V3',
      '    voltage: 3.3V',
      'tasks:',
      '  - id: T1-power',
      '    title: Power stage',
      '    status: pending',
      '    in_scope: [LDO]',
      '    out_of_scope: []',
      '    depends_on: []',
    ].join('\n') + '\n',
    'utf8',
  );
  return dir;
}

test('selection supports multi-step chunked circuit.yaml + design.md append/replace before finalize', async () => {
  const dir = await makeProjectDir();
  try {
    // Step 1: write first chunk of circuit.yaml (finalize=false -> no validation error yet, status unchanged)
    const r1 = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'replace',
      circuit_yaml: [
        'task_id: T1-power',
        'module: PowerTree',
        'ports:',
        '  - name: VBUS',
        '    dir: in',
        '  - name: VDD_3V3',
        '    dir: out',
        'components:',
        '  - ref: U1',
        '    part: AMS1117-3.3',
        '    lcsc: C6186',
        '    eda_device_uuid: uuid-u1',
        '    pkg: SOT-223',
      ].join('\n'),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.finalized, false);

    // Confirm plan.yaml status was NOT prematurely advanced
    const planMid = await fs.readFile(path.join(dir, '.eda-agent', 'plan.yaml'), 'utf8');
    assert.match(planMid, /status: pending/);

    // Step 2: append another component & nets preserving YAML indentation
    const r2 = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'append',
      circuit_yaml: [
        '  - ref: C1',
        '    part: 10uF 0805',
        '    lcsc: C15850',
        '    eda_device_uuid: uuid-c1',
        '    pkg: "0805"',
        'nets:',
        '  VBUS: [U1.3]',
        '  VDD_3V3: [U1.2, C1.1]',
        '  GND: [U1.1, C1.2]',
      ].join('\n'),
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.finalized, false);

    // Step 3: write design.md in two chunks (replace then append)
    const r3 = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'replace',
      design_md: '# T1-power 电源树设计\n\n## 1. 选型对比\n- AMS1117-3.3 (C6186)',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.finalized, false);

    const r4 = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'append',
      design_md: '## 2. 退耦与热设计\n- C1 = 10uF 0805 紧贴 VOUT',
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.finalized, false);

    // Step 4: finalize with summary only — validates staged circuit.yaml, preserves staged design.md, transitions status
    const rFinal = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: true,
      summary: 'T1-power 选型与校验完成',
    });
    assert.equal(rFinal.ok, true);
    assert.equal(rFinal.finalized, true);
    assert.equal(rFinal.status, 'selection_review');
    assert.equal(rFinal.stats?.components, 2);

    const finalMd = await fs.readFile(path.join(dir, '.eda-agent', 'modules', 'T1-power', 'design.md'), 'utf8');
    assert.match(finalMd, /1\. 选型对比/);
    assert.match(finalMd, /2\. 退耦与热设计/);

    const planAfter = await fs.readFile(path.join(dir, '.eda-agent', 'plan.yaml'), 'utf8');
    assert.match(planAfter, /status: selection_review/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('selection finalize rejects invalid staged circuit.yaml and allows replace recovery', async () => {
  const dir = await makeProjectDir();
  try {
    // Stage broken YAML (references undefined component R99)
    await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'replace',
      circuit_yaml: [
        'task_id: T1-power',
        'module: Broken',
        'components:',
        '  - ref: U1',
        '    part: AMS1117',
        '    lcsc: C6186',
        '    eda_device_uuid: uuid-u1',
        '    pkg: SOT-223',
        'nets:',
        '  GND: [U1.1, R99.2]',
      ].join('\n'),
    });

    const bad = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: true,
      summary: 'try finalize',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.finalized, false);
    assert.ok((bad.validation_errors?.length ?? 0) > 0);

    // Overwrite (replace) with valid YAML and finalize in one call
    const fixed = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: true,
      write_mode: 'replace',
      summary: 'fixed',
      circuit_yaml: [
        'task_id: T1-power',
        'module: Fixed',
        'components:',
        '  - ref: U1',
        '    part: AMS1117',
        '    lcsc: C6186',
        '    eda_device_uuid: uuid-u1',
        '    pkg: SOT-223',
        '  - ref: C1',
        '    part: 100nF',
        '    lcsc: C49678',
        '    eda_device_uuid: uuid-c1',
        '    pkg: "0603"',
        'nets:',
        '  GND: [U1.1, C1.2]',
        '  VDD_3V3: [U1.2, C1.1]',
      ].join('\n'),
    });
    assert.equal(fixed.ok, true);
    assert.equal(fixed.finalized, true);
    assert.equal(fixed.status, 'selection_review');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('selection staging is idempotent when a retry carries no new chunk', async () => {
  const dir = await makeProjectDir();
  try {
    const staged = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      write_mode: 'replace',
      design_md: '# staged design',
    });
    assert.equal(staged.ok, true);
    assert.equal(staged.finalized, false);

    const retry = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
      summary: 'checkpoint retry without a new chunk',
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.finalized, false);
    assert.deepEqual(retry.updated_files, []);
    assert.match(retry.note ?? '', /保留已有暂存文件/);

    const plan = await fs.readFile(path.join(dir, '.eda-agent', 'plan.yaml'), 'utf8');
    assert.match(plan, /status: pending/);
    const design = await fs.readFile(
      path.join(dir, '.eda-agent', 'modules', 'T1-power', 'design.md'),
      'utf8',
    );
    assert.equal(design, '# staged design\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('selection staging still rejects an empty first write', async () => {
  const dir = await makeProjectDir();
  try {
    const empty = await submitModuleArtifact(dir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: false,
    });
    assert.equal(empty.ok, false);
    assert.equal(empty.finalized, false);
    assert.match(empty.error ?? '', /circuit_yaml/);
    assert.match(empty.error ?? '', /design_md/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('audit role supports multi-step replace + append before finalizing and archiving', async () => {
  const dir = await makeProjectDir();
  try {
    const p1 = await submitModuleArtifact(dir, {
      role: 'audit',
      audit_scope: 'page',
      target_page: 'P1_Power',
      verdict: 'pass',
      finalize: false,
      write_mode: 'replace',
      report_md: '# 审计报告 P1_Power\n\n## Part 1\n- DRC 0 error',
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.finalized, false);
    const auditsBefore = await fs.readdir(path.join(dir, '.eda-agent', 'audits'));
    assert.equal(auditsBefore.length, 0);

    const p2 = await submitModuleArtifact(dir, {
      role: 'audit',
      audit_scope: 'page',
      target_page: 'P1_Power',
      verdict: 'pass',
      finalize: true,
      write_mode: 'append',
      summary: 'P1 通过审计',
      report_md: '## Part 2\n- 视觉复核无碰撞',
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.finalized, true);
    assert.ok(p2.archive_path);

    const report = await fs.readFile(path.join(dir, '.eda-agent', 'audit-report.md'), 'utf8');
    assert.match(report, /Part 1/);
    assert.match(report, /Part 2/);
    const auditsAfter = await fs.readdir(path.join(dir, '.eda-agent', 'audits'));
    const mdArchives = auditsAfter.filter((f) => f.endsWith('.md'));
    const ragPacks = auditsAfter.filter((f) => f.endsWith('.rag-pack.json'));
    assert.equal(mdArchives.length, 1);
    assert.equal(ragPacks.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
