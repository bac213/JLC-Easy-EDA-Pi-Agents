/**
 * Shared production dependency staging & aggressive-yet-safe runtime pruning engine.
 *
 * Used by both `scripts/bundle-release.mjs` (standalone `release/` bundle) and
 * `packages/desktop/scripts/stage-runtime.cjs` (Electron portable `.exe` / installer)
 * so both targets ship the exact same slimmed, dereferenced, Bun-ready runtime without
 * calling `npm install` during packaging.
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

export function isMatchingPlatform(pkgJson, platform = process.platform, arch = process.arch) {
  if (Array.isArray(pkgJson.os) && pkgJson.os.length > 0) {
    const neg = pkgJson.os.filter((x) => typeof x === 'string' && x.startsWith('!')).map((x) => x.slice(1));
    const pos = pkgJson.os.filter((x) => typeof x === 'string' && !x.startsWith('!'));
    if (neg.includes(platform)) return false;
    if (pos.length > 0 && !pos.includes(platform)) return false;
  }
  if (Array.isArray(pkgJson.cpu) && pkgJson.cpu.length > 0) {
    const neg = pkgJson.cpu.filter((x) => typeof x === 'string' && x.startsWith('!')).map((x) => x.slice(1));
    const pos = pkgJson.cpu.filter((x) => typeof x === 'string' && !x.startsWith('!'));
    if (neg.includes(arch)) return false;
    if (pos.length > 0 && !pos.includes(arch)) return false;
  }
  return true;
}

export function resolveInstalledPkgDir(depName, fromDir) {
  // 1. Walk ancestor `node_modules/<depName>/package.json` (handles Bun `.bun/<pkg>/node_modules` and legacy `.pnpm` stores, AND packages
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

/** Packages that are never needed in our desktop/Bun runtime and can be skipped during staging. */
const SKIP_STAGED_PACKAGES = new Set([
  // `@huggingface/transformers` node bundle already inlines what it needs and uses `onnxruntime-node`.
  'onnxruntime-web',
  // `sharp` native bindings are only used by transformers' image pipeline (we only run text embedding/rerank);
  // a tiny null stub is written in `pruneAgentNodeModules` to satisfy `import sharp from "sharp"`.
  'sharp',
]);

function shouldSkipPackage(depName) {
  if (SKIP_STAGED_PACKAGES.has(depName)) return true;
  if (depName.startsWith('@img/sharp-')) return true;
  if (depName.startsWith('@types/')) return true;
  return false;
}

export async function stageAgentProductionNodeModules(
  srcPackageDirs,
  targetNodeModulesDir,
  opts = {},
) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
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
      if (shouldSkipPackage(depName)) continue;
      queue.push({ depName, fromDir: pkgRoot, parentDstDir: null, optional: false });
    }
  }

  while (queue.length > 0) {
    const { depName, fromDir, parentDstDir, optional } = queue.shift();
    if (shouldSkipPackage(depName)) continue;
    const realDir = resolveInstalledPkgDir(depName, fromDir);
    if (!realDir) {
      if (!optional) {
        throw new Error(`[prune-runtime] Unable to resolve required production dependency "${depName}" from ${fromDir}`);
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
    if (optional && !isMatchingPlatform(subPkg, platform, arch)) continue;

    let dstDir;
    if (!topStaged.has(depName)) {
      topStaged.set(depName, realDir);
      dstDir = path.join(targetNodeModulesDir, depName);
    } else if (topStaged.get(depName) === realDir) {
      dstDir = path.join(targetNodeModulesDir, depName);
    } else if (parentDstDir) {
      dstDir = path.join(parentDstDir, 'node_modules', depName);
    } else {
      dstDir = path.join(targetNodeModulesDir, depName);
    }

    enqueueCopy(realDir, dstDir);

    const expandKey = `${realDir}::${dstDir}`;
    if (expandedRealAtDst.has(expandKey)) continue;
    expandedRealAtDst.add(expandKey);

    for (const subName of Object.keys(subPkg.dependencies ?? {})) {
      if (!shouldSkipPackage(subName)) {
        queue.push({ depName: subName, fromDir: realDir, parentDstDir: dstDir, optional: false });
      }
    }
    for (const subName of Object.keys(subPkg.optionalDependencies ?? {})) {
      if (!shouldSkipPackage(subName)) {
        queue.push({ depName: subName, fromDir: realDir, parentDstDir: dstDir, optional: true });
      }
    }
    for (const peerName of Object.keys(subPkg.peerDependencies ?? {})) {
      if (!shouldSkipPackage(peerName)) {
        queue.push({ depName: peerName, fromDir: realDir, parentDstDir: dstDir, optional: true });
      }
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
          return firstSeg !== 'node_modules';
        },
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, copyTasks.length)) }, () => worker()));
  return copyTasks.length;
}

export async function measureTree(dir) {
  let bytes = 0;
  let files = 0;
  if (!fsSync.existsSync(dir)) return { bytes, files };
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try {
          bytes += (await fs.stat(full)).size;
          files += 1;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { bytes, files };
}

async function rmQuiet(target) {
  await fs.rm(target, { recursive: true, force: true }).catch(() => {});
}

const PRUNABLE_DIR_NAMES = new Set([
  'docs',
  'doc',
  'examples',
  'example',
  '__tests__',
  '__mocks__',
  'tests',
  'test',
  'benchmarks',
  'benchmark',
  '.github',
  '.vscode',
]);

const KEEP_LICENSE_RE = /^(license|licence|notice|copying|third[_-]party)/i;
const PRUNABLE_FILE_RE = /\.(map|d\.ts|d\.mts|d\.cts|tsbuildinfo|md|markdown)$/i;

/**
 * Generic safe pruning for any staged `node_modules` directory: strips sourcemaps,
 * TypeScript declarations, top-level package docs/examples/tests, and non-license markdown.
 *
 * IMPORTANT: Never strip `doc/` / `test/` directories nested inside compiled code trees
 * (e.g. `yaml/dist/doc/` is YAML's runtime Document AST module, not documentation!).
 */
export async function pruneGenericNodeModules(nodeModulesDir, opts = {}) {
  if (!fsSync.existsSync(nodeModulesDir)) return;
  const preserveSourcePkgs = opts.preserveSourcePkgs ?? new Set(['@earendil-works']);

  async function walkPackage(pkgDir, pkgName, relInside = '') {
    let entries;
    try {
      entries = await fs.readdir(pkgDir, { withFileTypes: true });
    } catch {
      return;
    }
    const atPkgRoot = relInside === '';
    const scopeOrName = pkgName.startsWith('@') ? pkgName.split('/')[0] : pkgName;
    const keepTsSources = preserveSourcePkgs.has(scopeOrName);

    for (const e of entries) {
      const full = path.join(pkgDir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules') {
          await walkNodeModules(full);
          continue;
        }
        if (atPkgRoot && PRUNABLE_DIR_NAMES.has(e.name.toLowerCase())) {
          await rmQuiet(full);
          continue;
        }
        // Remove unused TypeScript `src/` directories at package root for packages that ship compiled JS.
        if (
          atPkgRoot &&
          !keepTsSources &&
          e.name === 'src' &&
          (pkgName === 'openai' ||
            pkgName === '@anthropic-ai/sdk' ||
            pkgName === 'cheerio' ||
            pkgName === 'pdf-lib' ||
            pkgName === 'koffi' ||
            pkgName === 'zod')
        ) {
          await rmQuiet(full);
          continue;
        }
        await walkPackage(full, pkgName, relInside ? `${relInside}/${e.name}` : e.name);
      } else if (e.isFile()) {
        if (KEEP_LICENSE_RE.test(e.name)) continue;
        if (PRUNABLE_FILE_RE.test(e.name)) {
          await rmQuiet(full);
        }
      }
    }
  }

  async function walkNodeModules(nmDir) {
    let entries;
    try {
      entries = await fs.readdir(nmDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(nmDir, e.name);
      if (e.name === '.bun' || e.name === '.pnpm') {
        // Walk Bun / legacy pnpm virtual store packages cleanly if present (e.g. Pinion standalone).
        for (const storeEntry of await fs.readdir(full, { withFileTypes: true }).catch(() => [])) {
          if (!storeEntry.isDirectory()) continue;
          if (storeEntry.name === 'node_modules') {
            await walkNodeModules(path.join(full, storeEntry.name));
            continue;
          }
          const nestedNm = path.join(full, storeEntry.name, 'node_modules');
          if (fsSync.existsSync(nestedNm)) await walkNodeModules(nestedNm);
        }
      } else if (e.name.startsWith('@')) {
        for (const sub of await fs.readdir(full, { withFileTypes: true }).catch(() => [])) {
          if (sub.isDirectory()) {
            await walkPackage(path.join(full, sub.name), `${e.name}/${sub.name}`);
          }
        }
      } else {
        await walkPackage(full, e.name);
      }
    }
  }

  await walkNodeModules(nodeModulesDir);
}

/**
 * Prune heavy multi-platform binaries, browser-only bundles, and unused artifacts
 * from `agent/node_modules`, and install a minimal null stub for `sharp` so
 * `@huggingface/transformers`'s static `import sharp from "sharp"` succeeds cleanly.
 */
export async function pruneAgentNodeModules(nodeModulesDir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const before = await measureTree(nodeModulesDir);

  // 1. Remove `onnxruntime-web` completely (139 MB browser WASM runtime unused by Node/Bun).
  await rmQuiet(path.join(nodeModulesDir, 'onnxruntime-web'));

  // 2. Keep ONLY target OS/arch native binaries in `onnxruntime-node/bin/napi-v*/<platform>/<arch>`.
  const ortBinRoot = path.join(nodeModulesDir, 'onnxruntime-node', 'bin');
  if (fsSync.existsSync(ortBinRoot)) {
    for (const napiDir of await fs.readdir(ortBinRoot, { withFileTypes: true })) {
      if (!napiDir.isDirectory()) continue;
      const napiPath = path.join(ortBinRoot, napiDir.name);
      for (const osEntry of await fs.readdir(napiPath, { withFileTypes: true })) {
        const osPath = path.join(napiPath, osEntry.name);
        if (!osEntry.isDirectory() || osEntry.name !== platform) {
          await rmQuiet(osPath);
          continue;
        }
        for (const archEntry of await fs.readdir(osPath, { withFileTypes: true })) {
          if (archEntry.name !== arch) {
            await rmQuiet(path.join(osPath, archEntry.name));
          }
        }
      }
    }
  }

  // 3. Keep ONLY target `<platform>_<arch>` native addon in `koffi/build/koffi/`.
  const koffiBuildRoot = path.join(nodeModulesDir, 'koffi', 'build', 'koffi');
  const targetKoffiDir = `${platform}_${arch}`;
  if (fsSync.existsSync(koffiBuildRoot)) {
    for (const entry of await fs.readdir(koffiBuildRoot, { withFileTypes: true })) {
      if (entry.name !== targetKoffiDir) {
        await rmQuiet(path.join(koffiBuildRoot, entry.name));
      }
    }
  }

  // 4. Replace `sharp` with a minimal null stub and remove `@img/sharp-*` (saves ~20 MB).
  //    `@huggingface/transformers` checks `if (sharp)` before calling sharp, and we only use text models.
  const imgScope = path.join(nodeModulesDir, '@img');
  if (fsSync.existsSync(imgScope)) {
    for (const entry of await fs.readdir(imgScope, { withFileTypes: true })) {
      if (entry.name.startsWith('sharp-')) {
        await rmQuiet(path.join(imgScope, entry.name));
      }
    }
    const remainingImg = await fs.readdir(imgScope).catch(() => []);
    if (remainingImg.length === 0) await rmQuiet(imgScope);
  }
  const sharpDir = path.join(nodeModulesDir, 'sharp');
  await rmQuiet(sharpDir);
  if (fsSync.existsSync(path.join(nodeModulesDir, '@huggingface', 'transformers'))) {
    await fs.mkdir(sharpDir, { recursive: true });
    await fs.writeFile(
      path.join(sharpDir, 'package.json'),
      JSON.stringify(
        {
          name: 'sharp',
          version: '0.0.0-stub',
          main: 'index.cjs',
          exports: { '.': { import: './index.mjs', require: './index.cjs', default: './index.mjs' } },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(sharpDir, 'index.mjs'),
      'export default function sharpStub() { throw new Error("sharp image processing is omitted in this slim text-only ONNX runtime"); }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(sharpDir, 'index.cjs'),
      'module.exports = function sharpStub() { throw new Error("sharp image processing is omitted in this slim text-only ONNX runtime"); };\n',
      'utf8',
    );
  }

  // 5. Prune unused `pdf-lib` UMD/minified browser bundles and old TS defs (keeps `cjs/` + `es/`).
  const pdfLibDir = path.join(nodeModulesDir, 'pdf-lib');
  if (fsSync.existsSync(pdfLibDir)) {
    for (const sub of ['dist', 'src', 'ts3.4', 'yarn.lock']) {
      await rmQuiet(path.join(pdfLibDir, sub));
    }
  }

  // 6. Prune unused `pdfjs-dist` directories (`pdfPageUtils.ts` uses `pdfjs-dist/legacy/build/pdf.mjs`).
  const pdfjsDir = path.join(nodeModulesDir, 'pdfjs-dist');
  if (fsSync.existsSync(pdfjsDir)) {
    for (const sub of ['build', 'web', 'types', 'image_decoders', 'webpack.mjs']) {
      await rmQuiet(path.join(pdfjsDir, sub));
    }
  }

  // 7. Prune duplicate browser/minified bundles inside `@huggingface/transformers/dist/`.
  const tfDir = path.join(nodeModulesDir, '@huggingface', 'transformers');
  if (fsSync.existsSync(tfDir)) {
    await rmQuiet(path.join(tfDir, 'types'));
    const tfDist = path.join(tfDir, 'dist');
    if (fsSync.existsSync(tfDist)) {
      const dropFiles = [
        'transformers.js',
        'transformers.min.js',
        'transformers.web.js',
        'transformers.web.min.js',
        'transformers.node.min.mjs',
        'transformers.node.min.cjs',
      ];
      for (const f of dropFiles) {
        await rmQuiet(path.join(tfDist, f));
      }
    }
  }

  // 8. Prune `@types/` packages if any crept in.
  await rmQuiet(path.join(nodeModulesDir, '@types'));

  // 9. Generic safe prune (maps, .d.ts, docs, tests, examples, non-license markdown).
  await pruneGenericNodeModules(nodeModulesDir);

  const after = await measureTree(nodeModulesDir);
  return {
    beforeMb: +(before.bytes / 1048576).toFixed(2),
    afterMb: +(after.bytes / 1048576).toFixed(2),
    savedMb: +((before.bytes - after.bytes) / 1048576).toFixed(2),
    beforeFiles: before.files,
    afterFiles: after.files,
  };
}

/**
 * Strip leaked source/test/dev files from a staged Next standalone `pinion/` directory
 * and run safe pruning on `pinion/node_modules`.
 */
export async function prunePinionStandalone(pinionDir) {
  const before = await measureTree(pinionDir);
  const keepTopLevel = new Set(['server.js', 'package.json', '.next', 'public', 'node_modules', 'data']);
  if (fsSync.existsSync(pinionDir)) {
    for (const entry of await fs.readdir(pinionDir, { withFileTypes: true })) {
      if (!keepTopLevel.has(entry.name)) {
        await rmQuiet(path.join(pinionDir, entry.name));
      }
    }
  }
  await rmQuiet(path.join(pinionDir, '.next', 'cache'));
  await pruneGenericNodeModules(path.join(pinionDir, 'node_modules'));
  const after = await measureTree(pinionDir);
  return {
    beforeMb: +(before.bytes / 1048576).toFixed(2),
    afterMb: +(after.bytes / 1048576).toFixed(2),
    savedMb: +((before.bytes - after.bytes) / 1048576).toFixed(2),
    beforeFiles: before.files,
    afterFiles: after.files,
  };
}

/**
 * Strip unused Chromium locale `.pak` files from an unpacked Electron `appOutDir`
 * (keeps `zh-CN.pak` and `en-US.pak` by default, saving ~44 MB).
 */
export async function pruneElectronLocales(appOutDir, keep = ['zh-CN.pak', 'en-US.pak']) {
  const localesDir = path.join(appOutDir, 'locales');
  if (!fsSync.existsSync(localesDir)) return { removed: 0, savedMb: 0 };
  const keepSet = new Set(keep.map((k) => k.toLowerCase()));
  let removed = 0;
  let savedBytes = 0;
  for (const entry of await fs.readdir(localesDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (keepSet.has(entry.name.toLowerCase())) continue;
    const full = path.join(localesDir, entry.name);
    try {
      savedBytes += (await fs.stat(full)).size;
      await fs.rm(full, { force: true });
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  return { removed, savedMb: +(savedBytes / 1048576).toFixed(2) };
}
