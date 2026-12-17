import { execSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBun } from './fetch-bun.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
/**
 * `RELEASE_DIR` packages somewhere else (a scratch dir, for instance) so a
 * verification run never touches a live `release/` — the first step below
 * deletes it, pi-home and workspaces included.
 */
const releaseDir = process.env.RELEASE_DIR
  ? path.resolve(rootDir, process.env.RELEASE_DIR)
  : path.join(rootDir, 'release');
const agentReleaseDir = path.join(releaseDir, 'agent');
const pinionReleaseDir = path.join(releaseDir, 'pinion');
const bunReleaseDir = path.join(releaseDir, 'bun');
const pinionDir = path.join(rootDir, 'packages', 'pinion-ui');
const pinionUrl = process.env.PINION_URL?.trim() || 'http://127.0.0.1:49630/';

const exists = (p) => fs.stat(p).then(() => true, () => false);

/**
 * Next writes `server.js` at the standalone root, or nested under the traced
 * workspace root when it infers one — find it either way.
 */
async function findServerJs(dir, depth = 0) {
  if (depth > 4) return null;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name === 'server.js')) return dir;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.next') continue;
    const found = await findServerJs(path.join(dir, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

/** Paths that must never reach a release package: pi credentials and homes. */
const SECRET_PATH = /(^|[\\/])(pi-home|auth\.json|mcp\.json|models\.json)([\\/]|$)/i;
async function findLeakedSecrets(dir) {
  const hits = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (SECRET_PATH.test(entry.name)) hits.push(full);
    else if (entry.isDirectory()) hits.push(...(await findLeakedSecrets(full)));
  }
  return hits;
}

await fs.rm(releaseDir, { recursive: true, force: true });
await fs.mkdir(path.join(releaseDir, 'ext'), { recursive: true });
await fs.mkdir(path.join(releaseDir, 'scripts'), { recursive: true });

// 1. Deploy standalone agent-daemon with production dependencies (including bundled @earendil-works/pi-coding-agent).
//    `pnpm deploy` can rewrite the project lockfile into a document that only
//    describes the managed pnpm itself; the next `pnpm install` would then prune
//    every workspace dependency (`tsc` disappears and the build fails), so put
//    the original back when that happens.
const lockfilePath = path.join(rootDir, 'pnpm-lock.yaml');
const lockfileBefore = await fs.readFile(lockfilePath, 'utf8').catch(() => null);
execSync(
  `pnpm --filter @eda-pi/agent-daemon deploy --prod --legacy "${agentReleaseDir}"`,
  { cwd: rootDir, stdio: 'inherit' },
);
const lockfileAfter = await fs.readFile(lockfilePath, 'utf8').catch(() => null);
if (
  lockfileBefore &&
  lockfileAfter !== lockfileBefore &&
  !/^ {2}packages\//m.test(lockfileAfter ?? '')
) {
  await fs.writeFile(lockfilePath, lockfileBefore, 'utf8');
  console.warn(
    '[bundle-release] restored pnpm-lock.yaml: `pnpm deploy` rewrote it without the workspace importers.',
  );
}

// 2. Create isolated pi-home directory inside the standalone bundle, plus the
//    workspaces folder the console offers as the default working directory.
await fs.mkdir(path.join(agentReleaseDir, 'pi-home'), { recursive: true });
await fs.mkdir(path.join(agentReleaseDir, 'workspaces'), { recursive: true });

// 2b. Role assets: the eda-tools extension, the role system prompts and the
//     unified knowledge seed lessons. Roles are spawned with a tool allowlist
//     that names the tools this extension provides, and the spawn only passes
//     --extension / --system-prompt when those files exist — so a pi-home
//     without them silently leaves every role with `read` and nothing else.
const assetsDir = path.join(rootDir, 'packages', 'agent-assets');
for (const entry of ['extensions', 'prompts', 'lessons', 'subcircuits']) {
  const from = path.join(assetsDir, entry);
  if (await exists(from)) {
    await fs.cp(from, path.join(agentReleaseDir, 'pi-home', entry), { recursive: true });
  }
}
// 2b-2. Optional lightweight distributable vector seed (only irreversible int8 embeddings + series C-code refs,
//       zero raw LCSC catalog SQL tables; lcsc-catalog.db stays strictly separate / user-built).
const seedVectorSrc = path.join(assetsDir, 'memory', 'parts-vectors-seed.db');
if (await exists(seedVectorSrc)) {
  const memDst = path.join(agentReleaseDir, 'pi-home', 'memory');
  await fs.mkdir(memDst, { recursive: true });
  await fs.copyFile(seedVectorSrc, path.join(memDst, 'parts-vectors-seed.db'));
}
// 2b-2b. Lightweight PCB Subcircuit GNN ONNX + local topology template index (~4 MB)
const gnnModelsSrc = path.join(assetsDir, 'models', 'pcb-gnn');
if (await exists(gnnModelsSrc)) {
  const modelsDst = path.join(agentReleaseDir, 'pi-home', 'models', 'pcb-gnn');
  await fs.mkdir(modelsDst, { recursive: true });
  await fs.cp(gnnModelsSrc, modelsDst, { recursive: true });
}

// 2b-3. Optional native Rust eda-core-cli hot-path worker binary
const rustCliName = process.platform === 'win32' ? 'eda-core-cli.exe' : 'eda-core-cli';
const rustCliSrc = path.join(rootDir, 'packages', 'eda-core', 'target', 'release', rustCliName);
if (await exists(rustCliSrc)) {
  const binDst = path.join(agentReleaseDir, 'bin');
  await fs.mkdir(binDst, { recursive: true });
  await fs.copyFile(rustCliSrc, path.join(binDst, rustCliName));
}

// 2c. Default MCP config: the selection role's allowlist names
//     mcp__pdf_reader__*, and those tools only exist when this server is
//     configured. Written only when absent, so a user's own mcp.json survives
//     a build that no longer starts from an empty pi-home.
const mcpPath = path.join(agentReleaseDir, 'pi-home', 'mcp.json');
if (!(await exists(mcpPath))) {
  await fs.writeFile(
    mcpPath,
    JSON.stringify(
      {
        $schema: 'https://pi.dev/schemas/mcp.schema.json',
        mcpServers: {
          pdf_reader: {
            command: 'node',
            // Resolved from the session working directory, which is always
            // release/agent/workspaces/<uuid> in both dev and release layouts.
            args: ['../../node_modules/@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js'],
            // `direct` declares the tools to the model. The default, `codemode`,
            // leaves them reachable only from codemode scripts, and the selection
            // role's allowlist has neither codemode nor tool_search.
            exposure: 'direct',
            description: 'PDF 阅读：按页读取文本、渲染页面原图（数据手册精读用）',
          },
        },
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
}

// 3. Build the Pinion console and stage its standalone server
console.log('[bundle-release] building the Pinion console (Next standalone)...');
try {
  execSync('bun run build', {
    cwd: pinionDir,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' },
  });
} catch (err) {
  throw new Error(
    'Building packages/pinion-ui failed. The console runs on Bun, so `bun` must be on PATH for a release build.',
    { cause: err },
  );
}
const standalone = path.join(pinionDir, '.next', 'standalone');
const stageRoot = (await exists(standalone)) ? await findServerJs(standalone) : null;
if (!stageRoot) {
  throw new Error(
    `No standalone server under ${standalone}. Is \`output: "standalone"\` set in next.config.ts?`,
  );
}
await fs.cp(stageRoot, pinionReleaseDir, { recursive: true });
// Next traces a developer's local `.env` into the standalone output. The
// launcher supplies every variable the console needs, and a release must
// not carry machine-specific absolute paths, so drop them here.
for (const entry of await fs.readdir(pinionReleaseDir, { withFileTypes: true })) {
  if (entry.isFile() && /^\.env(\.|$)/.test(entry.name) && entry.name !== '.env.example') {
    await fs.rm(path.join(pinionReleaseDir, entry.name));
  }
}
// Guard against the tracing root drifting back to the repo root, which
// used to pull `release/agent/pi-home` (pi credentials) into the bundle.
const leaked = await findLeakedSecrets(pinionReleaseDir);
if (leaked.length) {
  throw new Error(
    `Refusing to package: the staged console contains ${leaked.length} credential-like file(s), e.g. ${leaked[0]}. ` +
      'Check `outputFileTracingRoot` in packages/pinion-ui/next.config.ts.',
  );
}
// Static assets and public files are not traced; Next expects them next to server.js.
await fs.cp(
  path.join(pinionDir, '.next', 'static'),
  path.join(pinionReleaseDir, '.next', 'static'),
  { recursive: true },
);
const publicDir = path.join(pinionDir, 'public');
if (await exists(publicDir)) {
  await fs.cp(publicDir, path.join(pinionReleaseDir, 'public'), { recursive: true });
}
// The console's SQLite file lives here (DATABASE_URL in scripts/launch-release.mjs).
await fs.mkdir(path.join(pinionReleaseDir, 'data'), { recursive: true });

// 4. Fetch the portable Bun runtime the console needs (verified against SHASUMS256.txt)
console.log('[bundle-release] fetching the portable Bun runtime...');
await fetchBun(bunReleaseDir);
const bunVersion = (await fs.readFile(path.join(bunReleaseDir, '.bun-version'), 'utf8')).trim();

// 5. Copy the compiled legacy .eext bridge to relative path ./ext/eda-pi-bridge.eext.
//    The extension now lives under legacy/eext-shell and is no longer part of the
//    default build, so a release without it is valid: skip the copy and keep going.
const eextSource = path.join(rootDir, 'legacy', 'eext-shell', 'build', 'dist', 'eda-pi-bridge.eext');
const eextTarget = path.join(releaseDir, 'ext', 'eda-pi-bridge.eext');
if (await exists(eextSource)) {
  await fs.copyFile(eextSource, eextTarget);
} else {
  console.warn(
    `[bundle-release] skipped ./ext/eda-pi-bridge.eext: ${path.relative(rootDir, eextSource)} not found. ` +
      'Run `pnpm run build:eext-legacy` first to ship the legacy bridge extension.',
  );
}

// 6. Copy the protocol register script and the launcher, then write the one-click starter
await fs.copyFile(
  path.join(rootDir, 'scripts', 'register-protocol.ps1'),
  path.join(releaseDir, 'scripts', 'register-protocol.ps1'),
);
await fs.copyFile(
  path.join(rootDir, 'scripts', 'launch-release.mjs'),
  path.join(releaseDir, 'scripts', 'launch.mjs'),
);

await fs.writeFile(
  path.join(releaseDir, 'start-eda-pi.ps1'),
  `$env:EDA_PI_HOME = Join-Path $PSScriptRoot "agent\\pi-home"\nnode (Join-Path $PSScriptRoot "scripts\\launch.mjs")\n`,
  'utf-8',
);

const rootPkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf-8'));
const daemonPkg = JSON.parse(
  await fs.readFile(path.join(rootDir, 'packages', 'agent-daemon', 'package.json'), 'utf-8'),
);

// 7. Write unified release manifest.json
await fs.writeFile(
  path.join(releaseDir, 'manifest.json'),
  JSON.stringify(
    {
      name: 'eda-pi-agent',
      version: rootPkg.version,
      shellVersion: rootPkg.version,
      protocolVersion: '1.0.0',
      bundledPiPackage: '@earendil-works/pi-coding-agent',
      bundledPiVersion: daemonPkg.dependencies['@earendil-works/pi-coding-agent'],
      bundledBunVersion: bunVersion,
      eextRelativePath: './ext/eda-pi-bridge.eext',
      piHomeRelativePath: './agent/pi-home',
      consoleRelativePath: './pinion',
      consoleUrl: pinionUrl,
      launcherRelativePath: './scripts/launch.mjs',
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);

console.log(
  `[bundle-release] Standalone release package (bundled Pi + Pinion console on bun v${bunVersion}) ready at ${releaseDir}`,
);
