import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';

// Replace generated code trees as units so files removed from a new build
// don't linger in the installed package. Their parents also hold user data.
const generatedTrees = new Set([
  'agent/dist', 'agent/node_modules', 'agent/src', 'agent/test', 'agent/scripts',
  'agent/pi-home/models',
  'pinion/.next', 'pinion/node_modules', 'pinion/public',
]);
const firstInstallOnly = new Set([
  'agent/pi-home/mcp.json', 'agent/pi-home/memory/parts-vectors-seed.db',
]);
const runtimeDirectories = new Set(['agent/workspaces', 'agent/migration-staging', 'pinion/data']);
const piHomeAssets = new Set(['extensions', 'lessons', 'memory', 'models', 'prompts', 'subcircuits', 'mcp.json']);

async function renameWithRetry(from, to) {
  let lastErr;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY' && err?.code !== 'EACCES') throw err;
      if (attempt === 6) throw err;
      await new Promise((r) => setTimeout(r, attempt * 250));
    }
  }
  throw lastErr;
}

async function lstat(file) {
  try {
    return await fs.lstat(file);
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Publish only staged build output. Runtime directories remain in place. */
export async function publishRelease(stage, output, backup) {
  const moved = [];

  async function install(relativeDir) {
    const dest = path.join(output, relativeDir);
    const current = await lstat(dest);
    if (current && !current.isDirectory()) {
      throw new Error(`Release directory is not a regular directory: ${dest}`);
    }
    if (!current) await fs.mkdir(dest);
    if (runtimeDirectories.has(relativeDir)) return;

    const entries = await fs.readdir(path.join(stage, relativeDir), { withFileTypes: true });
    // Publish the manifest after all other output is in place.
    entries.sort((a, b) =>
      Number(a.name === 'manifest.json') - Number(b.name === 'manifest.json') || a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const relative = `${relativeDir ? `${relativeDir}/` : ''}${entry.name}`;
      if (relativeDir === 'agent/pi-home' && !piHomeAssets.has(entry.name)) continue;
      if (relativeDir === 'agent/pi-home/memory' && !firstInstallOnly.has(relative)) continue;
      const from = path.join(stage, relative);
      const to = path.join(output, relative);
      if (entry.isDirectory() && !generatedTrees.has(relative)) {
        await install(relative);
        continue;
      }
      if (firstInstallOnly.has(relative)) {
        try {
          await fs.copyFile(from, to, constants.COPYFILE_EXCL);
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
        continue;
      }
      if (relative === 'bun/bun.exe' || relative === 'bun/bun') {
        if ((await lstat(to))?.isFile() && (await fs.readFile(to)).equals(await fs.readFile(from))) {
          continue;
        }
      }

      const previous = path.join(backup, relative);
      const saved = Boolean(await lstat(to));
      if (saved) {
        await fs.mkdir(path.dirname(previous), { recursive: true });
        await renameWithRetry(to, previous);
      }
      const move = { from, to, previous, saved, installed: false };
      moved.push(move);
      await renameWithRetry(from, to);
      move.installed = true;
    }
  }

  try {
    await install('');
  } catch (err) {
    const rollbackErrors = [];
    for (const move of moved.reverse()) {
      try {
        if (move.installed) await renameWithRetry(move.to, move.from);
        if (move.saved) await renameWithRetry(move.previous, move.to);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError([err, ...rollbackErrors], `Release rollback incomplete. Previous build files are at ${backup}`);
    }
    throw new Error(`Could not publish release files: ${err.message}`, { cause: err });
  }
}
