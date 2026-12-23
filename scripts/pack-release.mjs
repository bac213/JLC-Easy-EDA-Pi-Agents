/**
 * Default distribution packager: builds the standard Electron desktop installer
 * (Windows NSIS Setup `.exe` / Linux `.deb`) for the current platform, publishes it
 * into `release/dist/` with `SHA256SUMS.txt`, and records its metadata in `release/manifest.json`.
 *
 * Usage:
 *   node scripts/pack-release.mjs                # build standard installer & publish to release/dist/
 *   node scripts/pack-release.mjs --portable     # build optional single-file portable artifact instead
 *   node scripts/pack-release.mjs --publish-only # copy an already-built artifact into release/dist/
 */
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let outDir = null;
  let publishOnly = false;
  let portable = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--publish-only') {
      publishOnly = true;
    } else if (arg === '--portable') {
      portable = true;
    } else if (arg === '--out-dir') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) throw new Error('[pack-release] --out-dir requires a path');
      outDir = next;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length).trim();
    }
  }
  return { outDir, publishOnly, portable };
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fsSync.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

const cli = parseArgs(process.argv.slice(2));
const releaseDir = cli.outDir
  ? path.resolve(cli.outDir)
  : process.env.RELEASE_DIR
    ? path.resolve(rootDir, process.env.RELEASE_DIR)
    : path.join(rootDir, 'release');

const rootPkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
const version = rootPkg.version;
const desktopDir = path.join(rootDir, 'packages', 'desktop');
const installersDir = path.join(desktopDir, 'dist', 'installers');

let packScript;
let expectedArtifact;
let artifactMatcher;
if (process.platform === 'win32') {
  if (cli.portable) {
    packScript = 'pack:win:portable';
    expectedArtifact = `JLC-EDA-Pi-Agents-${version}-win-${process.arch}-portable.exe`;
    artifactMatcher = (name) => name.endsWith('-portable.exe');
  } else {
    packScript = 'pack:win';
    expectedArtifact = `JLC-EDA-Pi-Agents-${version}-win-${process.arch}-setup.exe`;
    artifactMatcher = (name) => name.endsWith('-setup.exe');
  }
} else if (process.platform === 'linux') {
  if (cli.portable) {
    packScript = 'pack:linux:appimage';
    expectedArtifact = null;
    artifactMatcher = (name) => name.endsWith('.AppImage');
  } else {
    packScript = 'pack:linux';
    expectedArtifact = null;
    artifactMatcher = (name) => name.endsWith('.deb');
  }
} else {
  throw new Error(`[pack-release] Unsupported platform for desktop build: ${process.platform}`);
}

const modeLabel = cli.portable ? 'portable' : 'installer';

if (!cli.publishOnly) {
  // Clean stale temporary `.nsis.7z` archives left by interrupted builds before packing.
  if (fsSync.existsSync(installersDir)) {
    for (const entry of await fs.readdir(installersDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.nsis.7z')) {
        await fs.rm(path.join(installersDir, entry.name), { force: true });
      }
    }
  }
  console.log(`[pack-release] Packaging Electron desktop ${modeLabel} (${process.platform}-${process.arch})...`);
  execSync(`bun run --filter @eda-pi/desktop ${packScript}`, {
    cwd: rootDir,
    stdio: 'inherit',
  });
}

let artifactPath = expectedArtifact ? path.join(installersDir, expectedArtifact) : null;
if (!artifactPath || !fsSync.existsSync(artifactPath)) {
  if (fsSync.existsSync(installersDir)) {
    const entries = await fs.readdir(installersDir, { withFileTypes: true });
    const match = entries.find((e) => e.isFile() && artifactMatcher(e.name));
    if (match) artifactPath = path.join(installersDir, match.name);
  }
}

if (!artifactPath || !fsSync.existsSync(artifactPath)) {
  throw new Error(`[pack-release] Desktop ${modeLabel} artifact not found under ${installersDir}`);
}

const artifactName = path.basename(artifactPath);
const distOutDir = path.join(releaseDir, 'dist');
await fs.mkdir(distOutDir, { recursive: true });

// Remove stale versioned or cross-mode artifacts so release/dist/ always holds the current release cleanly.
const STALE_ARTIFACT_RE = /(-setup\.exe|-portable\.exe|\.deb|\.AppImage|\.blockmap)$/i;
for (const entry of await fs.readdir(distOutDir, { withFileTypes: true })) {
  if (entry.isFile() && STALE_ARTIFACT_RE.test(entry.name) && entry.name !== artifactName) {
    await fs.rm(path.join(distOutDir, entry.name), { force: true });
  }
}

const publishedPath = path.join(distOutDir, artifactName);
const tmpPath = `${publishedPath}.tmp`;
await fs.rm(tmpPath, { force: true }).catch(() => {});
await fs.copyFile(artifactPath, tmpPath);

// Windows Defender / Explorer preview can briefly hold an exclusive handle on freshly written
// large `.exe` files, causing `rename` to throw EPERM/EBUSY on the first attempt.
let renamed = false;
let lastRenameErr = null;
for (let attempt = 1; attempt <= 6; attempt++) {
  try {
    await fs.rm(publishedPath, { force: true }).catch(() => {});
    await fs.rename(tmpPath, publishedPath);
    renamed = true;
    break;
  } catch (err) {
    lastRenameErr = err;
    if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
    await new Promise((r) => setTimeout(r, attempt * 1000));
  }
}
if (!renamed) {
  await fs.rm(tmpPath, { force: true }).catch(() => {});
  throw new Error(
    `[pack-release] Failed to publish ${publishedPath} (${lastRenameErr?.code ?? lastRenameErr?.message}). ` +
      'If a previous installer window is open, close it and re-run `node scripts/pack-release.mjs --publish-only`.',
  );
}

const stat = await fs.stat(publishedPath);
const sha256 = await sha256File(publishedPath);
await fs.writeFile(path.join(distOutDir, 'SHA256SUMS.txt'), `${sha256}  ${artifactName}\n`, 'utf8');

const manifestPath = path.join(releaseDir, 'manifest.json');
if (fsSync.existsSync(manifestPath)) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const artifactInfo = {
    filename: artifactName,
    relativePath: `./dist/${artifactName}`,
    platform: process.platform,
    arch: process.arch,
    bytes: stat.size,
    sha256,
  };
  manifest.runtime = 'bun';
  if (cli.portable) {
    manifest.distribution = 'electron-portable';
    manifest.portableArtifact = artifactInfo;
    delete manifest.installerArtifact;
  } else {
    manifest.distribution = 'electron-installer';
    manifest.installerArtifact = artifactInfo;
    delete manifest.portableArtifact;
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

console.log(
  `[pack-release] Desktop ${modeLabel} ready: ${publishedPath} (${(stat.size / 1048576).toFixed(2)} MB, sha256=${sha256})`,
);
