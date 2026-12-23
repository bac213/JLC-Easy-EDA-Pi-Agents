import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchBun } from './fetch-bun.mjs';
import { publishRelease } from './publish-release.mjs';

async function sha256File(filePath) {
  const buf = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parseCliArgs(argv) {
  let outDir = null;
  let agentOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error('[bundle-release] --out-dir requires a target directory path');
      }
      outDir = next;
    } else if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length).trim();
      if (!val) throw new Error('[bundle-release] --out-dir= requires a non-empty path');
      outDir = val;
    } else if (arg === '--agent-only') {
      agentOnly = true;
    }
  }
  return { outDir, agentOnly };
}

const cli = parseCliArgs(process.argv.slice(2));

/**
 * `--out-dir <path>` (or `RELEASE_DIR`) packages into an isolated target directory so a
 * verification run never touches a live `release/` or rewrites repo lockfiles.
 */
const outputDir = cli.outDir
  ? path.resolve(cli.outDir)
  : process.env.RELEASE_DIR
    ? path.resolve(rootDir, process.env.RELEASE_DIR)
    : path.join(rootDir, 'release');
const repoPathFromOutput = path.relative(outputDir, rootDir);
if (!repoPathFromOutput || (!path.isAbsolute(repoPathFromOutput) && !repoPathFromOutput.startsWith(`..${path.sep}`) && repoPathFromOutput !== '..')) {
  throw new Error('[bundle-release] The output directory cannot contain the source workspace.');
}
const outputParent = path.dirname(outputDir);
await fs.mkdir(outputParent, { recursive: true });
const stageParent = await fs.realpath(outputParent);
const stageDir = await fs.mkdtemp(path.join(stageParent, '.release-stage-'));
const releaseDir = path.join(stageDir, 'bundle');
const agentReleaseDir = path.join(releaseDir, 'agent');
const pinionReleaseDir = path.join(releaseDir, 'pinion');
const bunReleaseDir = path.join(releaseDir, 'bun');
const pinionDir = path.join(rootDir, 'packages', 'pinion-ui');
const daemonSrcDir = path.join(rootDir, 'packages', 'agent-daemon');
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

process.on('exit', (code) => {
  if (code !== 0 && fsSync.existsSync(stageDir)) {
    console.error(`[bundle-release] Failed build staging directory: ${stageDir}`);
  }
});

await fs.mkdir(path.join(releaseDir, 'ext'), { recursive: true });
await fs.mkdir(path.join(releaseDir, 'scripts'), { recursive: true });

// 1. Stage agent-daemon with its installed production dependencies. The
//    dereferenced package tree can move with the release, and avoids pnpm
//    deploy's production-only changes to the workspace installation.
function isMatchingPlatform(pkgJson) {
  if (Array.isArray(pkgJson.os) && pkgJson.os.length > 0) {
    const neg = pkgJson.os.filter((x) => typeof x === 'string' && x.startsWith('!')).map((x) => x.slice(1));
    const pos = pkgJson.os.filter((x) => typeof x === 'string' && !x.startsWith('!'));
    if (neg.includes(process.platform)) return false;
    if (pos.length > 0 && !pos.includes(process.platform)) return false;
  }
  if (Array.isArray(pkgJson.cpu) && pkgJson.cpu.length > 0) {
    const neg = pkgJson.cpu.filter((x) => typeof x === 'string' && x.startsWith('!')).map((x) => x.slice(1));
    const pos = pkgJson.cpu.filter((x) => typeof x === 'string' && !x.startsWith('!'));
    if (neg.includes(process.arch)) return false;
    if (pos.length > 0 && !pos.includes(process.arch)) return false;
  }
  return true;
}

function resolveInstalledPkgDir(depName, fromDir) {
  // 1. Walk ancestor `node_modules/<depName>/package.json` (handles pnpm `.pnpm/<pkg>/node_modules` AND packages
  //    whose `"exports"` does not expose `./package.json`).
  let cur = fromDir;
  while (true) {
    const candPkg = path.join(cur, 'node_modules', depName, 'package.json');
    if (fsSync.existsSync(candPkg)) {
      return fsSync.realpathSync(path.dirname(candPkg));
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // 2. Fallback via createRequire resolution + upward package.json lookup
  try {
    const req = createRequire(path.join(fromDir, 'package.json'));
    const entry = req.resolve(depName);
    let dir = path.dirname(entry);
    while (true) {
      const pj = path.join(dir, 'package.json');
      if (fsSync.existsSync(pj)) {
        try {
          const parsed = JSON.parse(fsSync.readFileSync(pj, 'utf8'));
          if (parsed?.name === depName) return fsSync.realpathSync(dir);
        } catch {
          /* continue walking */
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* optional/uninstalled dependency */
  }
  return null;
}

async function stageAgentProductionNodeModules(srcPackageDirs, targetNodeModulesDir) {
  await fs.mkdir(targetNodeModulesDir, { recursive: true });
  const topStaged = new Map(); // depName -> realDir
  const copyTasks = []; // { realDir, dstDir }
  const scheduledDst = new Set();
  const expandedRealAtDst = new Set();

  const enqueueCopy = (realDir, dstDir) => {
    const normDst = path.resolve(dstDir);
    if (scheduledDst.has(normDst)) return;
    scheduledDst.add(normDst);
    copyTasks.push({ realDir, dstDir: normDst });
  };

  const queue = [];
  for (const pkgRoot of srcPackageDirs) {
    const pkgPath = path.join(pkgRoot, 'package.json');
    if (!fsSync.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8'));
    for (const [depName, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) continue;
      queue.push({ depName, fromDir: pkgRoot, parentDstDir: null, optional: false });
    }
  }

  while (queue.length > 0) {
    const { depName, fromDir, parentDstDir, optional } = queue.shift();
    const realDir = resolveInstalledPkgDir(depName, fromDir);
    if (!realDir) {
      if (!optional) {
        throw new Error(`[bundle-release] Unable to resolve required production dependency "${depName}" from ${fromDir}`);
      }
      continue;
    }
    const subPkgPath = path.join(realDir, 'package.json');
    let subPkg = {};
    try {
      subPkg = JSON.parse(fsSync.readFileSync(subPkgPath, 'utf8'));
    } catch {
      continue;
    }
    if (optional && !isMatchingPlatform(subPkg)) continue;

    let dstDir;
    if (!topStaged.has(depName)) {
      topStaged.set(depName, realDir);
      dstDir = path.join(targetNodeModulesDir, depName);
    } else if (topStaged.get(depName) === realDir) {
      dstDir = path.join(targetNodeModulesDir, depName);
    } else if (parentDstDir) {
      // Version conflict in pnpm graph: nest alternate version under parent package's own node_modules
      dstDir = path.join(parentDstDir, 'node_modules', depName);
    } else {
      dstDir = path.join(targetNodeModulesDir, depName);
    }

    enqueueCopy(realDir, dstDir);

    const expandKey = `${realDir}::${dstDir}`;
    if (expandedRealAtDst.has(expandKey)) continue;
    expandedRealAtDst.add(expandKey);

    for (const subName of Object.keys(subPkg.dependencies ?? {})) {
      queue.push({ depName: subName, fromDir: realDir, parentDstDir: dstDir, optional: false });
    }
    for (const subName of Object.keys(subPkg.optionalDependencies ?? {})) {
      queue.push({ depName: subName, fromDir: realDir, parentDstDir: dstDir, optional: true });
    }
    for (const peerName of Object.keys(subPkg.peerDependencies ?? {})) {
      // Only include peer dependencies if actually resolved in this package's pnpm context
      queue.push({ depName: peerName, fromDir: realDir, parentDstDir: dstDir, optional: true });
    }
  }

  const concurrency = 12;
  let idx = 0;
  const worker = async () => {
    while (idx < copyTasks.length) {
      const task = copyTasks[idx++];
      await fs.mkdir(path.dirname(task.dstDir), { recursive: true });
      await fs.cp(task.realDir, task.dstDir, {
        recursive: true,
        dereference: true,
        filter: (src) => {
          if (src === task.realDir) return true;
          const rel = path.relative(task.realDir, src);
          const firstSeg = rel.split(path.sep)[0];
          // Never copy pnpm sibling `node_modules` inside a package dir; transitive deps are staged explicitly.
          return firstSeg !== 'node_modules';
        },
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, copyTasks.length)) }, () => worker()));
  return copyTasks.length;
}

await fs.mkdir(agentReleaseDir, { recursive: true });
const daemonPkg = JSON.parse(await fs.readFile(path.join(daemonSrcDir, 'package.json'), 'utf-8'));
const distSrc = path.join(daemonSrcDir, 'dist');
if (!(await exists(path.join(distSrc, 'server.js')))) {
  throw new Error(`[bundle-release] Missing compiled agent-daemon dist at ${distSrc}; run tsc first.`);
}
const distDirectories = new Set(['bridge', 'ml', 'pcb', 'roles', 'runtime', 'scheduler', 'tools']);
await fs.cp(distSrc, path.join(agentReleaseDir, 'dist'), {
  recursive: true,
  filter: (src) => {
    const first = path.relative(distSrc, src).split(path.sep)[0];
    return !first || distDirectories.has(first) || first.endsWith('.js');
  },
});
for (const name of ['package.json', 'scripts', ...(cli.agentOnly ? [] : ['src', 'test', 'tsconfig.json'])]) {
  await fs.cp(path.join(daemonSrcDir, name), path.join(agentReleaseDir, name), { recursive: true });
}
const protoSrc = path.join(rootDir, 'packages', 'protocol');
const protoDst = path.join(agentReleaseDir, 'node_modules', '@eda-pi', 'protocol');
await fs.mkdir(protoDst, { recursive: true });
await fs.copyFile(path.join(protoSrc, 'package.json'), path.join(protoDst, 'package.json'));
await fs.cp(path.join(protoSrc, 'dist'), path.join(protoDst, 'dist'), { recursive: true });
const stagedPkgCount = await stageAgentProductionNodeModules([daemonSrcDir, protoSrc], path.join(agentReleaseDir, 'node_modules'));
console.log(`[bundle-release] Staged ${stagedPkgCount} dereferenced runtime packages.`);

// 1b. Guarantee `scripts/ort_worker.py` is always staged inside `agent/scripts/` (required for neural ORT runtime).
const ortWorkerSrc = path.join(daemonSrcDir, 'scripts', 'ort_worker.py');
const ortWorkerDst = path.join(agentReleaseDir, 'scripts', 'ort_worker.py');
if (await exists(ortWorkerSrc)) {
  await fs.mkdir(path.dirname(ortWorkerDst), { recursive: true });
  if (!(await exists(ortWorkerDst))) {
    await fs.copyFile(ortWorkerSrc, ortWorkerDst);
  }
} else {
  throw new Error(`[bundle-release] Missing required ORT worker script: ${ortWorkerSrc}`);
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
// 2b-2c. Roster neural models served by the ORT worker (Draft / Draft-Judge / Macro / Micro / Micro-Judge) + SHA-256 manifest.
//        P1-05: Traverse EVERY model declared in `manifest.json` (including `macro/`), verify source & copied SHA-256.
const neuralManifestSrc = path.join(assetsDir, 'models', 'manifest.json');
if (await exists(neuralManifestSrc)) {
  const modelsSrcRoot = path.join(assetsDir, 'models');
  const modelsRoot = path.join(agentReleaseDir, 'pi-home', 'models');
  await fs.mkdir(modelsRoot, { recursive: true });
  const manifestRaw = await fs.readFile(neuralManifestSrc, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  if (!manifest || !Array.isArray(manifest.models) || manifest.models.length === 0) {
    throw new Error(`[bundle-release] Invalid or empty neural model manifest: ${neuralManifestSrc}`);
  }
  await fs.copyFile(neuralManifestSrc, path.join(modelsRoot, 'manifest.json'));
  for (const entry of manifest.models) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) {
      throw new Error(`[bundle-release] Manifest model entry missing path: ${JSON.stringify(entry)}`);
    }
    const src = path.resolve(modelsSrcRoot, entry.path);
    const dst = path.resolve(modelsRoot, entry.path);
    if (!(await exists(src))) {
      throw new Error(`[bundle-release] Manifest model "${entry.id}" file missing: ${src}`);
    }
    if (typeof entry.bytes === 'number') {
      const st = await fs.stat(src);
      if (st.size !== entry.bytes) {
        throw new Error(
          `[bundle-release] Manifest model "${entry.id}" byte size mismatch: expected ${entry.bytes}, got ${st.size} (${src})`,
        );
      }
    }
    if (typeof entry.sha256 === 'string' && entry.sha256.trim()) {
      const expected = entry.sha256.trim().toLowerCase();
      const srcHash = (await sha256File(src)).toLowerCase();
      if (srcHash !== expected) {
        throw new Error(
          `[bundle-release] Source SHA-256 mismatch for "${entry.id}": expected ${expected}, got ${srcHash}`,
        );
      }
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
    if (typeof entry.sha256 === 'string' && entry.sha256.trim()) {
      const expected = entry.sha256.trim().toLowerCase();
      const dstHash = (await sha256File(dst)).toLowerCase();
      if (dstHash !== expected) {
        throw new Error(
          `[bundle-release] Copied SHA-256 mismatch for "${entry.id}": expected ${expected}, got ${dstHash}`,
        );
      }
    }
  }
  console.log(`[bundle-release] Verified & staged ${manifest.models.length} neural models from manifest.json.`);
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
            // Portable default only. Sessions actually run in the user's project
            // directory, so pinion rewrites this to an absolute launcher path
            // before spawning pi (packages/pinion-ui/lib/pi/mcp-config.ts).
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

let bunVersion = 'skipped-agent-only';
if (!cli.agentOnly) {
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
  // Next's traced tree can contain links that require elevated privileges
  // when copied as links on Windows.
  await fs.cp(stageRoot, pinionReleaseDir, { recursive: true, dereference: true });
  if (process.platform === 'win32') {
    // The Windows trace can leave package.json-only directories for these
    // eager Next runtime imports. Stage the exact versions used by Next.
    const requireFromPinion = createRequire(path.join(pinionDir, 'package.json'));
    const requireFromNext = createRequire(requireFromPinion.resolve('next/package.json'));
    for (const name of ['@swc/helpers', '@next/env']) {
      const source = path.dirname(requireFromNext.resolve(`${name}/package.json`));
      await fs.cp(source, path.join(pinionReleaseDir, 'node_modules', name), { recursive: true });
    }
  }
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
  bunVersion = (await fs.readFile(path.join(bunReleaseDir, '.bun-version'), 'utf8')).trim();
}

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

// Read optional metadata snapshots for unified release manifest
function readChannelFromVersion(ver) {
  const m = /-(alpha|beta|rc)\.\d+$/.exec(String(ver ?? ''));
  return m ? m[1] : 'stable';
}
let gitCommit = null;
try {
  gitCommit = execSync('git rev-parse --short HEAD', { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
} catch {
  gitCommit = null;
}
let rustCoreVersion = null;
try {
  const cargoRaw = await fs.readFile(path.join(rootDir, 'packages', 'eda-core', 'Cargo.toml'), 'utf8');
  const m = /^version\s*=\s*"([^"]+)"/m.exec(cargoRaw);
  rustCoreVersion = m ? m[1] : null;
} catch {
  rustCoreVersion = null;
}
let neuralModelsSummary = null;
try {
  const nm = JSON.parse(await fs.readFile(path.join(rootDir, 'packages', 'agent-assets', 'models', 'manifest.json'), 'utf8'));
  const versions = {};
  for (const m of nm.models ?? []) {
    if (m?.id && m?.version) versions[m.id] = m.version;
  }
  neuralModelsSummary = { schema: nm.schema ?? null, count: (nm.models ?? []).length, versions };
} catch {
  neuralModelsSummary = null;
}
let ragPackVersion = null;
try {
  const rp = JSON.parse(await fs.readFile(path.join(rootDir, 'packages', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json'), 'utf8'));
  ragPackVersion = rp?.meta?.schema_version ?? null;
} catch {
  ragPackVersion = null;
}
const hasLegacyEext = await exists(eextTarget);

// 7. Write unified release manifest.json
await fs.writeFile(
  path.join(releaseDir, 'manifest.json'),
  JSON.stringify(
    {
      name: 'eda-pi-agent',
      version: rootPkg.version,
      channel: readChannelFromVersion(rootPkg.version),
      gitCommit,
      protocolVersion: '1.0.0',
      rustCoreVersion,
      ragPackVersion,
      neuralModels: neuralModelsSummary,
      bundledPiPackage: '@earendil-works/pi-coding-agent',
      bundledPiVersion: daemonPkg.dependencies['@earendil-works/pi-coding-agent'],
      bundledBunVersion: bunVersion,
      ...(hasLegacyEext ? { shellVersion: rootPkg.version, eextRelativePath: './ext/eda-pi-bridge.eext' } : {}),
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

const publishDir = path.join(stageParent, path.basename(outputDir));
await publishRelease(releaseDir, publishDir, path.join(stageDir, 'previous'));
// stageDir is created as a direct child of the verified output parent. A
// running process may still hold old build files in the backup on Windows.
await fs.rm(stageDir, { recursive: true, force: true }).catch((err) => {
  console.warn(`[bundle-release] Published successfully; could not clean up ${stageDir}: ${err.message}`);
});

console.log(
  `[bundle-release] Standalone release package (bundled Pi + Pinion console on bun v${bunVersion}) ready at ${publishDir}`,
);
