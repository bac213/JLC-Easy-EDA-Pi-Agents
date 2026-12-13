import assert from 'node:assert/strict';
import test from 'node:test';
import { arenaExperiment, fixtureMatches } from '../scripts/pcb-arena.mjs';

const main = { uuid: 'm', name: 'PCB1', parentBoardName: 'Board1', parentProjectUuid: 'p' };
const target = { name: 'scratch', project: 'p', step: 'seed' };
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const run = new AsyncFunction('eda', 'target', `return (${arenaExperiment.toString()})(eda, 3, target)`);

function editor() {
  const doc = { documentType: 3, parentProjectUuid: 'p', uuid: 'm', tabId: 'tab' };
  return {
    dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'p', friendlyName: 'scratch' }) },
    dmt_Pcb: { getAllPcbsInfo: () => [main], getCurrentPcbInfo: () => main },
    dmt_SelectControl: { getCurrentDocumentInfo: () => ({ ...doc }) },
    dmt_EditorControl: { openDocument: () => 'tab', waitForDocumentReady: () => true },
    pcb_PrimitiveLine: { getAll: () => [], create: () => assert.fail('unexpected write') },
  };
}

test('arena refuses another project, a non-fresh seed and an unready tab', async () => {
  const eda = editor();
  await assert.rejects(run(eda, { ...target, project: 'user' }), /wrong project/);
  eda.dmt_Pcb.getAllPcbsInfo = () => [main, main];
  await assert.rejects(run(eda, target), /fresh fixture/);
  eda.dmt_Pcb.getAllPcbsInfo = () => [main];
  eda.dmt_EditorControl.waitForDocumentReady = () => false;
  await assert.rejects(run(eda, target), /not ready/);
});

test('arena checks tab and PCB after the read, before seeding', async () => {
  for (const change of [{ tabId: 'other' }, { uuid: 'other' }, { parentProjectUuid: 'other' }]) {
    const eda = editor(), before = eda.dmt_SelectControl.getCurrentDocumentInfo();
    eda.pcb_PrimitiveLine.getAll = () => {
      eda.dmt_SelectControl.getCurrentDocumentInfo = () => ({ ...before, ...change });
      return [];
    };
    await assert.rejects(run(eda, target), /wrong canvas/);
  }
});

test('UUID/title mismatch or a Board-bound slot stops before creating another slot', async () => {
  for (const change of [{ name: '_arena_2' }, { parentBoardName: 'Board1' }]) {
    const eda = editor();
    eda.dmt_Pcb.getAllPcbsInfo = () => [main, { uuid: 'a', name: '_arena_1', parentProjectUuid: 'p', ...change }];
    const state = { base: { uuid: 'm' }, board: 'Board1', first: 'a' };
    await assert.rejects(run(eda, { ...target, step: 'copy', state }), /slot binding changed|not detached/);
  }
});

test('disk witness rejects wrong PCB with identical primitive ID, stale name and stale endX', () => {
  const slot = { uuid: 'b', title: '_arena_2', board: '' };
  const index = { profile: { pcbs: { b: slot } } };
  const line = { id: 'shared', x: 490 };
  const atom = (type, data, id) => `${JSON.stringify({ type, id })}||${JSON.stringify(data)}`;
  const text = [atom('DOCHEAD', { docType: 'PCB', uuid: 'b' }), atom('META', slot),
    atom('LINE', { endX: 490 }, 'shared')].join('|\r\n');
  assert.ok(fixtureMatches(index, text, slot, line));
  for (const stale of [text.replace('"b"', '"m"'), text.replace('_arena_2', '_arena_1'), text.replace('490', '420')]) {
    assert.equal(fixtureMatches(index, stale, slot, line), false);
  }
});
