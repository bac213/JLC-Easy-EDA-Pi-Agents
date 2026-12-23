#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { arenaExperiment, fixtureMatches } from './pcb-arena.mjs';

// No project/session overrides or GUI fallback. Never pass an untrusted target to this writer.
const exec = promisify(execFile);
async function cli(...args) {
  const { stdout } = await exec('lceda-pro', args, { windowsHide: true, timeout: 100000 });
  const r = JSON.parse(stdout.trim());
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

async function run() {
  const name = 'PiArena-' + randomUUID().slice(0, 12);
  const dir = path.join(fileURLToPath(new URL('../../../tmp/', import.meta.url)), name + '.eprj3');
  const file = path.join(dir, name + '.eprj3');
  await mkdir(path.dirname(dir), { recursive: true });
  await mkdir(dir);
  await writeFile(file, JSON.stringify({ name, uuid: randomUUID().replaceAll('-', ''),
    profile: { boards: {}, schematics: {}, sheets: {}, pcbs: {}, panels: {} } }), { flag: 'wx' });
  console.log('Isolated fixture:', file);
  const owns = s => s?.headless === true && s.path === file && !!s.sessionId;
  // Tree readiness is not a disk barrier. Poll only reads; never replay a write.
  async function waitIndex({ uuid, title }, line) {
    if (!uuid || !/^[a-zA-Z0-9_]+$/.test(title)) throw new Error('Invalid slot');
    for (let i = 0; i < 50; i++) {
      try {
        const index = JSON.parse(await readFile(file, 'utf8'));
        const text = await readFile(path.join(dir, 'pcb', title + '.epcb2'), 'utf8');
        if (fixtureMatches(index, text, { uuid, title }, line)) return;
      } catch (e) {
        if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      }
      await sleep(200);
    }
    throw new Error('Disk did not converge: ' + title);
  }
  async function phase(reopen) {
    const opened = await cli('open', '--path', file, '--headless', 'true');
    if (!owns(opened)) throw new Error('Unconfirmed session; not touching it');
    const sid = opened.sessionId;
    const owned = async () => (await cli('session', 'list')).some(s => s.sessionId === sid &&
      s.status === 'alive' && s.origin === 'cli' && owns(s));
    const invoke = (code, args) => cli('invoke', '--session', sid, '--timeout', '90000',
      '--code', code, '--args', JSON.stringify(args));
    try {
      if (!await owned()) throw new Error('Missing isolated CLI session');
      // open() may return before the editor even begins loading the project.
      const start = Date.now();
      let project;
      while (!project && Date.now() - start < 45000) {
        project = await invoke(`const pr = eda.dmt_Project, p = await pr.getCurrentProjectInfo();
          if (!p?.uuid || p.friendlyName !== __CLI__.args.name) return null;
          return await pr.waitForReady(p.uuid, 3000) ? p.uuid : null;`, { name });
        if (!project) await sleep(300);
      }
      if (!project || !await owned()) throw new Error('Project not ready or session changed');
      const code = `return await (${arenaExperiment.toString()})(eda, EDMT_EditorDocumentType.PCB, __CLI__.args);`;
      const callStep = (step, state) => invoke(code, { name, project, step, state, reopen });
      if (reopen) {
        const verified = await callStep('reopen');
        if (!verified?.reopened) throw new Error('Missing reopen result');
        return verified;
      }
      const state = await callStep('seed');
      await waitIndex({ uuid: state.base.uuid, title: 'PCB1' }, state.base);
      for (const [action, slot] of [['create', 'first'], ['copy', 'second']]) {
        const created = await callStep(action, state);
        state[slot] = created.uuid;
        await waitIndex(created);
        await waitIndex(await callStep('rename', state));
      }
      const result = await callStep('race', state);
      if (!result?.expected) throw new Error('Missing probe result');
      const { main, a, b } = result.expected;
      for (const [line, title] of [[main, 'PCB1'], [a, '_arena_1'], [b, '_arena_2']]) {
        await waitIndex({ uuid: line.uuid, title }, line);
      }
      return { seedOpenMs: state.openMs, ...result };
    } finally {
      if (await owned()) {
        const closed = await cli('session', 'close', '--session', sid, '--destroy', 'true');
        if (closed?.status !== 'closed') throw new Error('Check scratch session ' + sid);
      } else console.warn('Session no longer verified; skipping close:', sid);
    }
  }
  const probe = await phase();
  console.log(JSON.stringify(probe));
  const persisted = await phase(probe.expected);
  console.log(JSON.stringify(persisted));
}

if (process.argv.length !== 2) {
  console.error('Usage: bun run probe:arena (only a newly generated headless project is allowed)');
  process.exitCode = 1;
} else run().catch(error => { console.error(error.stderr || error.message); process.exitCode = 1; });
