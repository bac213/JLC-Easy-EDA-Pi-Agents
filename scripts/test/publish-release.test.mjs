import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishRelease } from '../publish-release.mjs';

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(temp, 'pinion-release-test-'));
  assert.equal(path.dirname(dir), temp);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const stage = path.join(dir, 'staged');
  const output = path.join(dir, 'release');
  const backup = path.join(dir, 'previous');
  const write = async (root, relative, contents) => {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  };
  const read = (root, relative) => fs.readFile(path.join(root, relative), 'utf8');
  return { stage, output, backup, write, read };
}

test('rebuild leaves SQLite files, sessions, project data and settings in place', async (t) => {
  const { stage, output, backup, write, read } = await fixture(t);
  const preserved = [
    'agent/pi-home/memory/parts-memory.db', 'agent/pi-home/memory/parts-memory.db-wal',
    'agent/pi-home/memory/parts-memory.db-shm', 'agent/pi-home/memory/parts-vectors.db',
    'agent/pi-home/memory/parts-vectors-seed.db', 'agent/pi-home/sessions/history.jsonl',
    'agent/pi-home/auth.json', 'agent/pi-home/mcp.json',
    'agent/workspaces/project/design.md', 'agent/migration-staging/manifest.json',
    'pinion/data/pinion.db', 'pinion/data/pinion.db-wal',
  ];
  for (const file of preserved) {
    await write(output, file, `original ${file}`);
    await write(stage, file, `staged ${file}`);
  }
  await write(output, 'agent/dist/obsolete.js', 'old');
  await write(stage, 'agent/dist/index.js', 'new');
  await write(stage, 'agent/pi-home/extensions/eda-tools/index.ts', 'new tool');
  const openFile = await fs.open(path.join(output, preserved[0]), 'r');
  try {
    const before = await openFile.stat();
    await publishRelease(stage, output, backup);
    const after = await fs.stat(path.join(output, preserved[0]));
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
  } finally {
    await openFile.close();
  }
  for (const file of preserved) assert.equal(await read(output, file), `original ${file}`);
  assert.equal(await read(output, 'agent/dist/index.js'), 'new');
  assert.equal(await read(output, 'agent/pi-home/extensions/eda-tools/index.ts'), 'new tool');
  await assert.rejects(read(output, 'agent/dist/obsolete.js'), { code: 'ENOENT' });
});

test('a publish error restores the old code and leaves runtime files alone', async (t) => {
  const { stage, output, backup, write, read } = await fixture(t);
  await write(output, 'agent/dist/index.js', 'old code');
  await write(output, 'agent/pi-home/memory/parts-memory.db', 'original db');
  await write(output, 'pinion', 'blocks directory creation');
  await write(stage, 'agent/dist/index.js', 'new code');
  await write(stage, 'pinion/server.js', 'new server');
  await assert.rejects(publishRelease(stage, output, backup), /Could not publish/);
  assert.equal(await read(output, 'agent/dist/index.js'), 'old code');
  assert.equal(await read(output, 'agent/pi-home/memory/parts-memory.db'), 'original db');
});

test('a fresh release gets defaults without inheriting staged runtime databases', async (t) => {
  const { stage, output, backup, write, read } = await fixture(t);
  await write(stage, 'agent/pi-home/mcp.json', 'default MCP config');
  await write(stage, 'agent/pi-home/memory/parts-vectors-seed.db', 'distributed seed');
  await write(stage, 'agent/pi-home/memory/parts-memory.db', 'runtime database');
  await write(stage, 'pinion/data/pinion.db', 'runtime database');
  await publishRelease(stage, output, backup);
  assert.equal(await read(output, 'agent/pi-home/mcp.json'), 'default MCP config');
  assert.equal(await read(output, 'agent/pi-home/memory/parts-vectors-seed.db'), 'distributed seed');
  await assert.rejects(read(output, 'agent/pi-home/memory/parts-memory.db'), { code: 'ENOENT' });
  await assert.rejects(read(output, 'pinion/data/pinion.db'), { code: 'ENOENT' });
});
