import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
function host() {
  const listeners = new Map();
  const external = {};
  const dialogs = [];
  const add = (id, type, fn) => listeners.set(id, fn);
  const eda = {
    pcb_Event: {
      addMouseEventListener: add, addPrimitiveEventListener: add,
      isEventListenerAlreadyExist: id => listeners.has(id), removeEventListener: id => listeners.delete(id),
    },
    sys_ExternalApi: {
      unregister: (ns, name) => delete external[ns]?.[name],
      register: (ns, name, fn) => { (external[ns] ??= {})[name] = fn; },
    },
    sys_Message: { showToastMessage() {} },
    sys_Dialog: { showInformationMessage(text) { dialogs.push(text); } },
  };
  const menu = () => runInNewContext(`${source}\nedaEsbuildExportName`, { eda, external });
  return { menu, listeners, dialogs, external };
}

test('new menu contexts read the listener closure, including after stop', async () => {
  const { menu, listeners, dialogs, external } = host();
  menu().watchSelection();
  const callback = [...listeners.values()][0];
  callback('selected', [{ id: 'private' }]);
  callback('selected', [{}, {}]);
  await menu().showReport();
  assert.match(dialogs[0], /共 2 次回调/);
  assert.match(dialogs[0], /#2 selected 数组长度 2/);
  assert.doesNotMatch(JSON.stringify(external.piM2c7855.getReport()), /private/);
  menu().stop();
  assert.equal(listeners.size, 0);
  assert.equal((await menu().getReport()).count, 2);
  menu().watchChanges();
  assert.equal(listeners.size, 1);
  callback('selected', []);
  assert.equal((await menu().getReport()).count, 0);
  for (let i = 0; i < 80; i++) [...listeners.values()][0]('modify', {});
  const report = await menu().getReport();
  assert.equal(report.count, 80);
  assert.equal(report.recent.length, 64);
});

test('absent report never looks like a zero count', async () => {
  const { menu, dialogs } = host();
  await menu().showReport();
  assert.match(dialogs[0], /不可用/);
  assert.doesNotMatch(dialogs[0], /0 次回调/);
});
