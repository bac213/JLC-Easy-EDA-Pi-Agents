#!/usr/bin/env node
/**
 * Unified release version contract tool (Single Source of Truth = root package.json).
 *
 * Usage:
 *   node scripts/version.mjs show
 *   node scripts/version.mjs check
 *   node scripts/version.mjs set <semver>   # e.g. 0.2.0-beta.1
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.(0|[1-9]\d*))?$/;

const JSON_TARGETS = [
  'package.json',
  'packages/protocol/package.json',
  'packages/agent-daemon/package.json',
  'packages/pinion-ui/package.json',
  'packages/desktop/package.json',
];

const PROTOCOL_CONSTANTS = 'packages/protocol/src/constants.ts';
const CARGO_TOML = 'packages/eda-core/Cargo.toml';

export function parseChannel(version) {
  const m = SEMVER_RE.exec(version);
  if (!m) return null;
  return m[4] ?? 'stable';
}

function readJsonVersion(relPath) {
  const full = path.join(rootDir, relPath);
  const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
  return String(parsed.version ?? '');
}

function writeJsonVersion(relPath, version) {
  const full = path.join(rootDir, relPath);
  const raw = fs.readFileSync(full, 'utf8');
  const updated = raw.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
  if (updated === raw) return false;
  fs.writeFileSync(full, updated, 'utf8');
  return true;
}

function readConstantsVersion() {
  const full = path.join(rootDir, PROTOCOL_CONSTANTS);
  const raw = fs.readFileSync(full, 'utf8');
  const m = /export\s+const\s+APP_VERSION\s*=\s*'([^']+)'/.exec(raw);
  return m ? m[1] : '';
}

function writeConstantsVersion(version) {
  const full = path.join(rootDir, PROTOCOL_CONSTANTS);
  const raw = fs.readFileSync(full, 'utf8');
  const updated = raw.replace(
    /(export\s+const\s+APP_VERSION\s*=\s*)'[^']*'/,
    `$1'${version}'`,
  );
  if (!/export\s+const\s+APP_VERSION\s*=/.test(updated)) {
    throw new Error(`APP_VERSION constant not found in ${PROTOCOL_CONSTANTS}`);
  }
  if (updated === raw) return false;
  fs.writeFileSync(full, updated, 'utf8');
  return true;
}

function readCargoVersion() {
  const full = path.join(rootDir, CARGO_TOML);
  const raw = fs.readFileSync(full, 'utf8');
  const m = /^version\s*=\s*"([^"]+)"/m.exec(raw);
  return m ? m[1] : '';
}

function writeCargoVersion(version) {
  const full = path.join(rootDir, CARGO_TOML);
  const raw = fs.readFileSync(full, 'utf8');
  const updated = raw.replace(/^(version\s*=\s*)"[^"]*"/m, `$1"${version}"`);
  if (updated === raw) return false;
  fs.writeFileSync(full, updated, 'utf8');
  return true;
}

function collectVersions() {
  const rows = JSON_TARGETS.map((rel) => ({ file: rel, version: readJsonVersion(rel) }));
  rows.push({ file: PROTOCOL_CONSTANTS, version: readConstantsVersion() });
  rows.push({ file: CARGO_TOML, version: readCargoVersion() });
  return rows;
}

const [cmd = 'show', arg] = process.argv.slice(2);

if (cmd === 'show') {
  const rootVer = readJsonVersion('package.json');
  const channel = parseChannel(rootVer) ?? 'invalid';
  console.log(`version=${rootVer} channel=${channel}`);
  for (const row of collectVersions()) {
    console.log(`  ${row.file.padEnd(40)} ${row.version}`);
  }
} else if (cmd === 'check') {
  const rootVer = readJsonVersion('package.json');
  if (!SEMVER_RE.test(rootVer)) {
    console.error(`[version:check] FAIL: root package.json version "${rootVer}" violates SemVer contract (${SEMVER_RE})`);
    process.exit(1);
  }
  const rows = collectVersions();
  const drifted = rows.filter((r) => r.version !== rootVer);
  if (drifted.length > 0) {
    console.error(`[version:check] FAIL: version drift detected (expected ${rootVer}):`);
    for (const d of drifted) {
      console.error(`  - ${d.file}: "${d.version}"`);
    }
    console.error(`Run: pnpm run version:set ${rootVer}`);
    process.exit(1);
  }
  console.log(`[version:check] OK: ${rows.length}/${rows.length} manifests synced at ${rootVer} (channel=${parseChannel(rootVer)})`);
} else if (cmd === 'set') {
  const nextVer = (arg ?? '').trim();
  if (!SEMVER_RE.test(nextVer)) {
    console.error(`[version:set] Invalid version "${nextVer}". Expected MAJOR.MINOR.PATCH[-(alpha|beta|rc).N], e.g. 0.2.0-beta.1`);
    process.exit(1);
  }
  let changed = 0;
  for (const rel of JSON_TARGETS) {
    if (writeJsonVersion(rel, nextVer)) changed++;
  }
  if (writeConstantsVersion(nextVer)) changed++;
  if (writeCargoVersion(nextVer)) changed++;
  console.log(`[version:set] Synced version to ${nextVer} (${changed} file(s) updated).`);
} else {
  console.error(`Unknown subcommand "${cmd}". Use: show | check | set <version>`);
  process.exit(1);
}
