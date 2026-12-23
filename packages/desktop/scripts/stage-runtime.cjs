const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ANYMD_PLATFORMS = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64-gnu',
  'linux-arm64': 'linux-arm64-gnu',
  'win32-x64': 'win32-x64-msvc',
};

module.exports = async ({ appOutDir, electronPlatformName, arch }) => {
  if (electronPlatformName !== process.platform) {
    throw new Error('Build the installer on its target OS so the bundled services use matching native dependencies.');
  }

  const repo = path.resolve(__dirname, '..', '..', '..');
  const agent = path.join(repo, 'packages', 'agent-daemon');
  const protocol = path.join(repo, 'packages', 'protocol');
  const runtime = path.join(appOutDir, 'resources', 'runtime');
  const agentOut = path.join(runtime, 'agent');
  const pinionOut = path.join(runtime, 'pinion');
  const piAssetsOut = path.join(runtime, 'pi-assets');
  const bunName = process.platform === 'win32' ? 'bun.exe' : 'bun';

  for (const file of [
    path.join(agentOut, 'dist', 'index.js'),
    path.join(agentOut, 'dist', 'pcb', 'capture.iife.txt'),
    path.join(agentOut, 'dist', 'pcb', 'apply.iife.txt'),
    path.join(protocol, 'dist', 'index.js'),
    path.join(pinionOut, 'server.js'),
    path.join(runtime, 'bun', bunName),
  ]) {
    await fs.access(file).catch(() => {
      throw new Error('Missing installer input: ' + file);
    });
  }

  // Load shared offline staging & pruning engine (`scripts/prune-runtime.mjs`).
  const pruneMod = await import(pathToFileURL(path.join(repo, 'scripts', 'prune-runtime.mjs')).href);

  // 1. Stage Pinion standalone runtime `node_modules` and prune dev/map/dts bloat.
  await fs.cp(path.join(repo, 'release', 'pinion', 'node_modules'), path.join(pinionOut, 'node_modules'), {
    recursive: true,
    dereference: true,
  });
  const pinionStats = await pruneMod.prunePinionStandalone(pinionOut);
  console.log(
    `[stage-runtime] Pruned runtime/pinion: ${pinionStats.beforeMb} MB (${pinionStats.beforeFiles} files) -> ` +
      `${pinionStats.afterMb} MB (${pinionStats.afterFiles} files), saved ${pinionStats.savedMb} MB`,
  );

  // 2. Stage minimal `agent/package.json` + `@eda-pi/protocol` + dereferenced production deps
  //    offline directly from the workspace store (no `npm install` network call!).
  const manifest = JSON.parse(await fs.readFile(path.join(agent, 'package.json'), 'utf8'));
  await fs.writeFile(
    path.join(agentOut, 'package.json'),
    JSON.stringify(
      {
        name: manifest.name,
        version: manifest.version,
        type: manifest.type,
        private: true,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const agentNodeModules = path.join(agentOut, 'node_modules');
  const protoDst = path.join(agentNodeModules, '@eda-pi', 'protocol');
  await fs.mkdir(protoDst, { recursive: true });
  await fs.copyFile(path.join(protocol, 'package.json'), path.join(protoDst, 'package.json'));
  await fs.cp(path.join(protocol, 'dist'), path.join(protoDst, 'dist'), {
    recursive: true,
    filter: (src) => fsSync.statSync(src).isDirectory() || src.endsWith('.js'),
  });

  const stagedCount = await pruneMod.stageAgentProductionNodeModules([agent, protocol], agentNodeModules, {
    platform: process.platform,
    arch: process.arch,
  });
  const agentStats = await pruneMod.pruneAgentNodeModules(agentNodeModules, {
    platform: process.platform,
    arch: process.arch,
  });
  console.log(
    `[stage-runtime] Staged ${stagedCount} packages & pruned runtime/agent/node_modules: ` +
      `${agentStats.beforeMb} MB (${agentStats.beforeFiles} files) -> ` +
      `${agentStats.afterMb} MB (${agentStats.afterFiles} files), saved ${agentStats.savedMb} MB`,
  );

  // 3. Stage optional compiled Rust `eda-core-cli` hot-path binary if present.
  const rustCliName = process.platform === 'win32' ? 'eda-core-cli.exe' : 'eda-core-cli';
  const rustCandidates = [
    path.join(repo, 'packages', 'eda-core', 'target', 'release', rustCliName),
    path.join(repo, 'release', 'agent', 'bin', rustCliName),
  ];
  const rustSrc = rustCandidates.find((p) => fsSync.existsSync(p));
  if (rustSrc) {
    const binOut = path.join(agentOut, 'bin');
    await fs.mkdir(binOut, { recursive: true });
    await fs.copyFile(rustSrc, path.join(binOut, rustCliName));
    if (process.platform !== 'win32') await fs.chmod(path.join(binOut, rustCliName), 0o755);
    console.log(`[stage-runtime] Bundled Rust core binary: ${rustCliName}`);
  } else {
    console.warn(`[stage-runtime] Rust core binary ${rustCliName} not found; continuing with TS fallback.`);
  }

  // 4. Write default `pi-assets/mcp.json` (zero Node dependency; `mcp-config.ts` absolutizes on startup).
  await fs.mkdir(piAssetsOut, { recursive: true });
  const platKey = ANYMD_PLATFORMS[`${process.platform}-${process.arch}`];
  const anymdExe = process.platform === 'win32' ? 'anymd.exe' : 'anymd';
  const nativeAnymd = platKey
    ? path.join(agentNodeModules, '@sylphx', `anymd-${platKey}`, anymdExe)
    : null;
  const hasNativeAnymd = Boolean(nativeAnymd && fsSync.existsSync(nativeAnymd));
  await fs.writeFile(
    path.join(piAssetsOut, 'mcp.json'),
    JSON.stringify(
      {
        $schema: 'https://pi.dev/schemas/mcp.schema.json',
        mcpServers: {
          pdf_reader: {
            command: hasNativeAnymd
              ? `../../node_modules/@sylphx/anymd-${platKey}/${anymdExe}`
              : `../../../bun/${bunName}`,
            args: hasNativeAnymd
              ? []
              : ['../../node_modules/@sylphx/pdf-reader-mcp/bin/pdf-reader-mcp.js'],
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

  // 5. Trim unused Chromium locale `.pak` files (keeps zh-CN + en-US, saves ~44 MB).
  const localeStats = await pruneMod.pruneElectronLocales(appOutDir, ['zh-CN.pak', 'en-US.pak']);
  console.log(
    `[stage-runtime] Pruned ${localeStats.removed} unused Electron locales, saved ${localeStats.savedMb} MB`,
  );

  const eextPath = path.join(runtime, 'ext', 'eda-pi-bridge.eext');
  if (fsSync.existsSync(eextPath)) {
    console.log('[stage-runtime] Bundled EasyEDA bridge extension: runtime/ext/eda-pi-bridge.eext');
  }

  const ragModelsDir = path.join(runtime, 'rag-models');
  const requiredRagFiles = [
    path.join(ragModelsDir, 'onnx-community', 'embeddinggemma-2-ONNX', 'onnx', 'model_quantized.onnx'),
    path.join(ragModelsDir, 'onnx-community', 'embeddinggemma-2-ONNX', 'onnx', 'model_quantized.onnx_data'),
    path.join(ragModelsDir, 'onnx-community', 'gte-multilingual-reranker-base', 'onnx', 'model_quantized.onnx'),
  ];
  for (const rf of requiredRagFiles) {
    if (!fsSync.existsSync(rf)) {
      throw new Error('Missing bundled RAG model asset: ' + rf + ' (run `node scripts/fetch-rag-models.mjs` or `bun run release:runtime`)');
    }
  }
  const ragStats = await pruneMod.measureTree(ragModelsDir);
  console.log(
    `[stage-runtime] Bundled offline Embedding + Reranker engines: ${(ragStats.bytes / 1048576).toFixed(2)} MB (${ragStats.files} files)`,
  );

  const builtinOrtWorker = path.join(runtime, 'agent', 'scripts', 'ort_worker.mjs');
  const bundledOrtNode = path.join(runtime, 'agent', 'node_modules', 'onnxruntime-node');
  if (!fsSync.existsSync(builtinOrtWorker) || !fsSync.existsSync(bundledOrtNode)) {
    throw new Error(
      `Missing built-in zero-Python ORT neural runtime assets (${builtinOrtWorker} / ${bundledOrtNode}). Run \`bun run release:runtime\` first.`,
    );
  }
  console.log('[stage-runtime] Verified built-in zero-Python ORT neural runtime (onnxruntime-node + ort_worker.mjs)');

  const totalStats = await pruneMod.measureTree(appOutDir);
  console.log(
    `[stage-runtime] Final unpacked Electron app size: ${(totalStats.bytes / 1048576).toFixed(2)} MB (${totalStats.files} files)`,
  );
};
