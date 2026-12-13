import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import ts from 'typescript';

test('PCB shortcut follows the pointer across displays and brings back the same preview without reloading', () => {
  let area = { x: 2560, y: -650, width: 1440, height: 2520 };
  let shortcut, panel, loads = 0;
  const screen = { getCursorScreenPoint: () => ({ x: area.x + 10, y: area.y + 200 }),
    getDisplayNearestPoint: () => ({ workArea: area }) };
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    constructor(options) { super(); panel = this; this.bounds = options; }
    async loadURL() { loads++; }
    isDestroyed() { return false; }
    isMinimized() { return !!this.minimized; }
    restore() { this.minimized = false; }
    getBounds() { return this.bounds; }
    setBounds(b) { this.bounds = { ...this.bounds, ...b }; }
    show() { this.shown = true; }
    setAlwaysOnTop(value) { this.top = value; }
    moveTop() { this.raised = true; }
    focus() { this.focused = true; }
  }
  const electron = { BrowserWindow, screen, globalShortcut: {register(_,fn) {shortcut=fn;return true;}} };
  const source = readFileSync(new URL('../src/pcbLayout.ts',import.meta.url),'utf8');
  const api = {};
  runInNewContext(ts.transpile(source, {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}),
    { exports:api, require: name => name==='electron' ? electron : {PINION_URL:'http://localhost'} });
  api.registerPcbShortcut(); shortcut(); panel.emit('ready-to-show');
  assert.equal(panel.bounds.x,2780);assert.equal(panel.bounds.y,265);
  assert.ok(panel.shown && panel.top && panel.raised && panel.focused);
  const original=panel;panel.minimized=true;panel.top=panel.raised=panel.focused=false;
  area={x:0,y:0,width:2560,height:1392}; shortcut();
  assert.equal(panel,original);assert.equal(loads,1);
  assert.equal(panel.bounds.x,780);assert.equal(panel.bounds.y,351);
  assert.ok(!panel.minimized && panel.top && panel.raised && panel.focused);
});
