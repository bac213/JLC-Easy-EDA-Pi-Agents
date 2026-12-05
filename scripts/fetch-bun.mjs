/**
 * Fetch the official portable Bun build for this platform.
 *
 * The release ships the Pinion console, which can only run on Bun
 * (`bun:sqlite` cannot load under Node), so the bundle carries its own Bun
 * binary instead of depending on one being installed. The download is
 * checked against the SHA-256 list published with the same GitHub release.
 *
 *   node scripts/fetch-bun.mjs <destDir> [version]
 *
 * Env: BUN_VERSION, BUN_ASSET (override the asset name), BUN_BASE_URL.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream, rmSync, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BUN_VERSION = '1.4.2';

const ASSETS = {
  'win32-x64': 'bun-windows-x64.zip',
  'win32-arm64': 'bun-windows-arm64.zip',
  'darwin-x64': 'bun-darwin-x64.zip',
  'darwin-arm64': 'bun-darwin-aarch64.zip',
  'linux-x64': 'bun-linux-x64.zip',
  'linux-arm64': 'bun-linux-aarch64.zip',
};

export function bunBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'bun.exe' : 'bun';
}

function assetFor(platform, arch) {
  const asset = ASSETS[`${platform}-${arch}`];
  if (!asset) {
    throw new Error(
      `No portable Bun build is published for ${platform}-${arch}. Set BUN_ASSET to override.`,
    );
  }
  return asset;
}

const RETRIES = 3;

/**
 * `fetch` with a few spaced retries: a release build wipes its target
 * directory before it downloads anything, so one flaky connection must not
 * leave a half-built package behind. Client errors (4xx) are not retried.
 */
async function fetchWithRetry(url, what) {
  let lastError;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.retryable = res.status >= 500;
        throw err;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (err.retryable === false || attempt === RETRIES) break;
      const waitMs = attempt * 3000;
      console.warn(
        `[fetch-bun] ${what} failed (${err.message}); retrying in ${waitMs / 1000}s (${attempt}/${RETRIES - 1})...`,
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  throw new Error(`Could not fetch ${what} from ${url}: ${lastError?.message ?? 'unknown error'}`, {
    cause: lastError,
  });
}

async function download(url, file) {
  const res = await fetchWithRetry(url, 'the Bun archive');
  if (!res.body) throw new Error(`Download failed: ${url} -> empty response body`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
}

async function sha256(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

/**
 * Unpack `zip` into `dir`, which must be empty. No single archiver is
 * guaranteed to exist on a build machine, so try several and start each
 * attempt from a clean directory (the `.NET` 2-argument call refuses to
 * overwrite, and Windows PowerShell 5.1 has no 3-argument overload).
 */
function extract(zip, dir) {
  const env = { ...process.env, FETCH_BUN_ZIP: zip, FETCH_BUN_DEST: dir };
  const attempts =
    process.platform === 'win32'
      ? [
          ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:FETCH_BUN_ZIP -DestinationPath $env:FETCH_BUN_DEST -Force']],
          ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:FETCH_BUN_ZIP, $env:FETCH_BUN_DEST)']],
          ['tar', ['-xf', zip, '-C', dir]],
        ]
      : [
          ['unzip', ['-o', '-q', zip, '-d', dir]],
          ['tar', ['-xf', zip, '-C', dir]],
        ];

  const failures = [];
  for (const [command, args] of attempts) {
    try {
      execFileSync(command, args, { stdio: 'inherit', env });
      return;
    } catch (err) {
      failures.push(`${command}: ${String(err.message).split('\n')[0]}`);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
  }
  throw new Error(`Could not extract ${zip}. Tried:\n  ${failures.join('\n  ')}`);
}

async function findBinary(dir, name) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findBinary(full, name);
      if (found) return found;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

/**
 * Make sure `destDir` holds the portable Bun binary for this platform and
 * return its path. A matching `.bun-version` marker skips the download.
 */
export async function fetchBun(destDir, opts = {}) {
  const version = opts.version ?? process.env.BUN_VERSION ?? DEFAULT_BUN_VERSION;
  const asset = opts.asset ?? process.env.BUN_ASSET ?? assetFor(process.platform, process.arch);
  const base =
    opts.baseUrl ??
    process.env.BUN_BASE_URL ??
    `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
  const name = bunBinaryName();
  const target = path.join(destDir, name);
  const marker = path.join(destDir, '.bun-version');

  const cached = await fs.readFile(marker, 'utf8').catch(() => null);
  if (!opts.force && cached?.trim() === version && (await fs.stat(target).catch(() => null))) {
    console.log(`[fetch-bun] ${target} already present (bun v${version})`);
    return target;
  }

  await fs.mkdir(destDir, { recursive: true });
  const tmp = path.join(destDir, '.tmp');
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.mkdir(tmp, { recursive: true });
  const zip = path.join(tmp, asset);

  console.log(`[fetch-bun] downloading bun v${version} (${asset})...`);
  await download(`${base}/${asset}`, zip);

  const sumsRes = await fetchWithRetry(`${base}/SHASUMS256.txt`, 'SHASUMS256.txt');
  const sums = await sumsRes.text();
  const line = sums.split(/\r?\n/).find((l) => l.trim().endsWith(asset));
  const expected = line ? line.trim().split(/\s+/)[0] : null;
  if (!expected) throw new Error(`SHASUMS256.txt has no entry for ${asset}`);
  const actual = await sha256(zip);
  if (actual !== expected) {
    throw new Error(`Checksum mismatch for ${asset}: expected ${expected}, got ${actual}`);
  }
  console.log('[fetch-bun] checksum ok');

  extract(zip, tmp);
  const found = await findBinary(tmp, name);
  if (!found) throw new Error(`The archive did not contain ${name}`);
  await fs.copyFile(found, target);
  if (process.platform !== 'win32') await fs.chmod(target, 0o755);
  // A truncated or wrongly unpacked binary would only fail much later, when
  // the launcher starts the console — catch it here instead.
  let reported;
  try {
    reported = execFileSync(target, ['--version'], { encoding: 'utf8' }).trim();
  } catch (err) {
    throw new Error(`The extracted Bun binary does not run: ${target}`, { cause: err });
  }
  if (!reported.includes(version)) {
    throw new Error(`Expected bun ${version} at ${target}, but it reports ${reported || 'nothing'}`);
  }
  await fs.writeFile(marker, `${version}\n`, 'utf8');
  await fs.rm(tmp, { recursive: true, force: true });
  console.log(`[fetch-bun] ready: ${target}`);
  return target;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = process.argv[2];
  if (!dest) {
    console.error('Usage: node scripts/fetch-bun.mjs <destDir> [version]');
    process.exit(2);
  }
  await fetchBun(path.resolve(dest), { version: process.argv[3] });
}
