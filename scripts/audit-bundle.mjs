#!/usr/bin/env bun
/**
 * Offline Auditable & Reproducible Session/Operation Bundle CLI (`eda-audit-bundle/v1`).
 *
 * Zero external dependencies — pure Bun using built-in node:zlib, node:crypto, node:fs, node:path.
 *
 * Commands:
 *   verify  <bundle.zip> [--json]
 *   inspect <bundle.zip> [--json]
 *   diff    <baseline.zip> <candidate.zip> [--json]
 *   replay  <bundle.zip> [--dry-run] [--live] [--daemon <url>] [--target-cwd <dir>]
 *                        [--control-secret <secret>] [--stop-on-drift] [--allow-unverified]
 *                        [--report <path>] [--json]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { exportVideoScriptFromLoaded } from './audit-video-script.mjs';
import {
  CANVAS_REPLAY_SCHEMA,
  compileCanvasReplayV2FromEntries,
  runCanvasReplayV2,
} from './audit-replay-v2.mjs';

export const BUNDLE_SCHEMA = 'eda-audit-bundle/v1';
export const SUPPORTED_BUNDLE_SCHEMAS = new Set(['eda-audit-bundle/v1', 'eda-audit-bundle/v2']);
export { CANVAS_REPLAY_SCHEMA };
export const LEDGER_SCHEMA = 'eda-ops-ledger/v1';
export const REPLAY_PLAN_SCHEMA = 'eda-replay-plan/v1';
export const REPRO_CASE_SCHEMA = 'eda-repro-case/v1';
export const GENESIS_HASH = 'GENESIS';

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:49620';
const CANONICAL_VERDICT_GATES = ['sch_drc', 'sch_audit', 'pcb_drc', 'pcb_dfm', 'pcb_sim'];

// ---------------------------------------------------------------------------
// Crypto & Canonical JSON
// ---------------------------------------------------------------------------

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      return 'null';
    }
    return JSON.stringify(value);
  }
  if (typeof value.toJSON === 'function') {
    return canonicalJson(value.toJSON());
  }
  if (Array.isArray(value)) {
    return (
      '[' +
      value
        .map((item) =>
          item === undefined || typeof item === 'function' || typeof item === 'symbol'
            ? 'null'
            : canonicalJson(item),
        )
        .join(',') +
      ']'
    );
  }
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts = [];
  for (const key of keys) {
    const v = value[key];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return '{' + parts.join(',') + '}';
}

export function computeLedgerEntryHash(entry) {
  const payload = { ...entry };
  delete payload.entry_hash;
  return sha256Hex(`${entry.prev_hash}\n${canonicalJson(payload)}`);
}

// ---------------------------------------------------------------------------
// Standard ZIP Reader & Writer (Zero external deps: Stored=0, Deflate=8)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const ZIP_SIG_LOCAL_HEADER = 0x04034b50;
const ZIP_SIG_CENTRAL_DIR = 0x02014b50;
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_FLAG_UTF8 = 0x0800;

function validateZipEntryPath(entryPath, { allowDirectory = false } = {}) {
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new Error('Invalid ZIP entry path: empty path');
  }
  if (entryPath.includes('\0')) {
    throw new Error(`Unsafe ZIP entry path (null byte): ${JSON.stringify(entryPath)}`);
  }
  if (entryPath.includes('\\')) {
    throw new Error(`Unsafe ZIP entry path (backslash / Zip-Slip): ${entryPath}`);
  }
  if (entryPath.startsWith('/')) {
    throw new Error(`Unsafe ZIP entry path (absolute path / Zip-Slip): ${entryPath}`);
  }
  if (/^[A-Za-z]:/.test(entryPath)) {
    throw new Error(`Unsafe ZIP entry path (drive prefix / Zip-Slip): ${entryPath}`);
  }

  const isDir = entryPath.endsWith('/');
  if (isDir && !allowDirectory) {
    throw new Error(`Invalid ZIP file entry path (trailing slash): ${entryPath}`);
  }

  const trimmed = isDir ? entryPath.slice(0, -1) : entryPath;
  if (trimmed.length === 0) {
    throw new Error(`Unsafe ZIP entry path: ${entryPath}`);
  }

  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new Error(`Unsafe ZIP entry path (traversal / Zip-Slip): ${entryPath}`);
    }
  }
}

function toBuffer(input) {
  if (typeof input === 'string') {
    return fs.readFileSync(input);
  }
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('ZIP input must be a file path string, Buffer, or Uint8Array');
}

function findEocdOffset(buf) {
  if (buf.length < 22) {
    throw new Error('Invalid ZIP archive: file smaller than 22-byte EOCD minimum');
  }
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === ZIP_SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  throw new Error('Invalid ZIP archive: End of Central Directory (EOCD) signature not found');
}

/**
 * Parse a standard ZIP archive into a Map<posixPath, Buffer>.
 * Supports Stored (0) and Deflate (8), UTF-8 filenames, CRC-32 validation, and Zip-Slip rejection.
 */
export function readZipEntries(input, options = {}) {
  const buf = toBuffer(input);
  const skipCrcCheck = Boolean(options?.skipCrcCheck);

  const eocdPos = findEocdOffset(buf);
  const diskNumber = buf.readUInt16LE(eocdPos + 4);
  const cdStartDisk = buf.readUInt16LE(eocdPos + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdPos + 8);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (
    totalEntries === 0xffff ||
    entriesOnDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('Unsupported ZIP64 archive');
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error('Invalid ZIP archive: Central Directory extends past EOCD');
  }

  const entries = new Map();
  let offset = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > cdEnd) {
      throw new Error(`Invalid ZIP archive: truncated Central Directory header at entry ${i}`);
    }
    if (buf.readUInt32LE(offset) !== ZIP_SIG_CENTRAL_DIR) {
      throw new Error(`Invalid ZIP archive: bad Central Directory signature at offset ${offset}`);
    }

    const compressionMethod = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
    if (nextOffset > cdEnd) {
      throw new Error(`Invalid ZIP archive: Central Directory entry ${i} overflows directory bounds`);
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('Unsupported ZIP64 entry size or offset');
    }

    const fileName = buf.subarray(offset + 46, offset + 46 + fileNameLen).toString('utf8');
    validateZipEntryPath(fileName, { allowDirectory: true });

    const isDir = fileName.endsWith('/');
    if (isDir) {
      if (uncompressedSize !== 0 || compressedSize !== 0) {
        throw new Error(`Invalid ZIP directory entry with non-zero payload: ${fileName}`);
      }
      offset = nextOffset;
      continue;
    }

    if (entries.has(fileName)) {
      throw new Error(`Invalid ZIP archive: duplicate entry path "${fileName}"`);
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP archive: Local File Header out of bounds for "${fileName}"`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== ZIP_SIG_LOCAL_HEADER) {
      throw new Error(`Invalid ZIP archive: bad Local File Header signature for "${fileName}"`);
    }

    const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > cdOffset) {
      throw new Error(`Invalid ZIP archive: entry data overflows Central Directory for "${fileName}"`);
    }

    const localFileName = buf
      .subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lfNameLen)
      .toString('utf8');
    if (localFileName !== fileName) {
      throw new Error(
        `Invalid ZIP archive: Local/Central filename mismatch ("${localFileName}" vs "${fileName}")`,
      );
    }

    const compressedData = buf.subarray(dataStart, dataEnd);
    let data;
    if (compressionMethod === 0) {
      if (compressedData.length !== uncompressedSize) {
        throw new Error(`Invalid ZIP Stored entry size mismatch for "${fileName}"`);
      }
      data = Buffer.from(compressedData);
    } else if (compressionMethod === 8) {
      try {
        data = zlib.inflateRawSync(compressedData);
      } catch (err) {
        throw new Error(
          `Failed to inflate Deflate entry "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (data.length !== uncompressedSize) {
        throw new Error(
          `Invalid ZIP Deflate uncompressed size mismatch for "${fileName}" (expected ${uncompressedSize}, got ${data.length})`,
        );
      }
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${compressionMethod} for "${fileName}" (only Stored=0 and Deflate=8 supported)`,
      );
    }

    if (!skipCrcCheck) {
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `ZIP CRC-32 mismatch for "${fileName}" (expected 0x${expectedCrc.toString(16).padStart(8, '0')}, got 0x${actualCrc.toString(16).padStart(8, '0')})`,
        );
      }
    }

    entries.set(fileName, data);
    offset = nextOffset;
  }

  return entries;
}

function encodeDosDateTime(date = new Date(Date.UTC(2026, 0, 1, 0, 0, 0))) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function normalizeZipInputEntries(entries) {
  const list = [];
  if (entries instanceof Map) {
    for (const [name, data] of entries.entries()) {
      list.push({ name, data });
    }
  } else if (Array.isArray(entries)) {
    for (const item of entries) {
      list.push({
        name: item.name ?? item.path,
        data: item.data,
        compress: item.compress,
      });
    }
  } else if (entries && typeof entries === 'object') {
    for (const [name, data] of Object.entries(entries)) {
      list.push({ name, data });
    }
  } else {
    throw new TypeError('createZipBuffer expects a Map, Array, or plain object of entries');
  }
  return list;
}

/**
 * Create a standard ZIP Buffer (zero external deps, supports Stored=0 and Deflate=8, UTF-8 names).
 */
export function createZipBuffer(entries, options = {}) {
  const normalized = normalizeZipInputEntries(entries);
  const allowUnsafePaths = Boolean(options?.allowUnsafePaths);
  const allowDuplicates = Boolean(options?.allowDuplicates);
  const defaultCompress = options?.compress;
  const { dosTime, dosDate } = encodeDosDateTime(options?.mtime instanceof Date ? options.mtime : undefined);

  const seen = new Set();
  const localChunks = [];
  const centralChunks = [];
  let localOffset = 0;

  for (const item of normalized) {
    const entryName = item.name;
    if (!allowUnsafePaths) {
      validateZipEntryPath(entryName, { allowDirectory: false });
    }
    if (!allowDuplicates && seen.has(entryName)) {
      throw new Error(`Duplicate ZIP entry name: ${entryName}`);
    }
    seen.add(entryName);

    const rawData =
      typeof item.data === 'string'
        ? Buffer.from(item.data, 'utf8')
        : Buffer.isBuffer(item.data)
          ? item.data
          : Buffer.from(item.data);

    const nameBuf = Buffer.from(entryName, 'utf8');
    const crc = crc32(rawData);
    const compressMode = item.compress !== undefined ? item.compress : defaultCompress;

    let method = 0;
    let payload = rawData;
    if (compressMode === true) {
      method = 8;
      payload = zlib.deflateRawSync(rawData);
    } else if (compressMode === false) {
      method = 0;
      payload = rawData;
    } else if (rawData.length > 0) {
      const deflated = zlib.deflateRawSync(rawData);
      if (deflated.length < rawData.length) {
        method = 8;
        payload = deflated;
      }
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_SIG_LOCAL_HEADER, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, payload);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(ZIP_SIG_CENTRAL_DIR, 0);
    cdHeader.writeUInt16LE(20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(dosTime, 12);
    cdHeader.writeUInt16LE(dosDate, 14);
    cdHeader.writeUInt32LE(crc, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(rawData.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30); // extra len
    cdHeader.writeUInt16LE(0, 32); // comment len
    cdHeader.writeUInt16LE(0, 34); // disk start
    cdHeader.writeUInt16LE(0, 36); // internal attrs
    cdHeader.writeUInt32LE(0, 38); // external attrs
    cdHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(cdHeader, nameBuf);
    localOffset += localHeader.length + nameBuf.length + payload.length;
  }

  const cdOffset = localOffset;
  const cdBuffer = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localChunks, cdBuffer, eocd]);
}

// ---------------------------------------------------------------------------
// Ledger Hash-Chain Verification (`eda-ops-ledger/v1`)
// ---------------------------------------------------------------------------

export function verifyLedgerText(text) {
  const errors = [];
  const rawLines = String(text ?? '').split(/\r?\n/);
  let entryCount = 0;
  let headHash = null;
  let tailHash = GENESIS_HASH;
  let prevHash = GENESIS_HASH;
  let prevSeq = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.trim().length === 0) continue;

    const lineNum = i + 1;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (err) {
      errors.push(`Line ${lineNum}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`Line ${lineNum}: ledger entry must be a JSON object`);
      continue;
    }

    entryCount += 1;
    const expectedSeq = prevSeq + 1;

    if (entry.schema !== undefined && entry.schema !== LEDGER_SCHEMA) {
      errors.push(`Line ${lineNum} (seq ${entry.seq}): unexpected schema "${entry.schema}" (expected "${LEDGER_SCHEMA}")`);
    }

    if (!Number.isInteger(entry.seq) || entry.seq !== expectedSeq) {
      errors.push(`Line ${lineNum}: expected seq ${expectedSeq}, got ${JSON.stringify(entry.seq)}`);
    }

    if (expectedSeq === 1) {
      if (entry.prev_hash !== GENESIS_HASH) {
        errors.push(`Line ${lineNum} (seq 1): prev_hash must be "${GENESIS_HASH}", got ${JSON.stringify(entry.prev_hash)}`);
      }
    } else if (entry.prev_hash !== prevHash) {
      errors.push(
        `Line ${lineNum} (seq ${entry.seq}): prev_hash chain break (expected ${prevHash}, got ${JSON.stringify(entry.prev_hash)})`,
      );
    }

    if (typeof entry.entry_hash !== 'string' || !/^[0-9a-f]{64}$/i.test(entry.entry_hash)) {
      errors.push(`Line ${lineNum} (seq ${entry.seq}): missing or malformed entry_hash`);
    } else {
      const computed = computeLedgerEntryHash(entry);
      if (entry.entry_hash.toLowerCase() !== computed) {
        errors.push(
          `Line ${lineNum} (seq ${entry.seq}): entry_hash mismatch (recorded ${entry.entry_hash}, computed ${computed})`,
        );
      }
    }

    if (entryCount === 1) {
      headHash = typeof entry.entry_hash === 'string' ? entry.entry_hash : null;
    }
    if (typeof entry.entry_hash === 'string') {
      tailHash = entry.entry_hash;
      prevHash = entry.entry_hash;
    } else {
      tailHash = null;
      prevHash = null;
    }
    prevSeq = expectedSeq;
  }

  return {
    valid: errors.length === 0,
    schema: LEDGER_SCHEMA,
    entry_count: entryCount,
    head_hash: headHash,
    tail_hash: entryCount > 0 ? tailHash : GENESIS_HASH,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Bundle Verification (`eda-audit-bundle/v1`)
// ---------------------------------------------------------------------------

function parseSha256Sums(text) {
  const map = new Map();
  const errors = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;

    const match = /^([0-9a-fA-F]{64})  (.+)$/.exec(line);
    if (!match) {
      errors.push(`SHA256SUMS.txt line ${i + 1}: invalid format (expected "<64-hex>  <posix-path>")`);
      continue;
    }
    const hash = match[1].toLowerCase();
    const filePath = match[2];
    if (filePath === 'SHA256SUMS.txt') {
      errors.push(`SHA256SUMS.txt line ${i + 1}: must not list SHA256SUMS.txt itself`);
      continue;
    }
    if (map.has(filePath)) {
      errors.push(`SHA256SUMS.txt line ${i + 1}: duplicate entry "${filePath}"`);
      continue;
    }
    map.set(filePath, hash);
  }

  return { map, errors };
}

function verifyLoadedEntries(entries, bundlePath = null) {
  const errors = [];
  const warnings = [];
  const unmanifestedFiles = [];

  const manifestBuf = entries.get('manifest.json');
  const sumsBuf = entries.get('SHA256SUMS.txt');

  if (!manifestBuf) {
    errors.push('Missing required file: manifest.json');
  }
  if (!sumsBuf) {
    errors.push('Missing required file: SHA256SUMS.txt');
  }

  let manifest = null;
  if (manifestBuf) {
    try {
      manifest = JSON.parse(manifestBuf.toString('utf8'));
    } catch (err) {
      errors.push(`Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (manifest !== null) {
    if (typeof manifest !== 'object' || Array.isArray(manifest)) {
      errors.push('manifest.json must be a JSON object');
      manifest = null;
    } else {
      if (!SUPPORTED_BUNDLE_SCHEMAS.has(manifest.schema)) {
        errors.push(`Unexpected manifest.schema "${manifest.schema}" (expected one of: ${[...SUPPORTED_BUNDLE_SCHEMAS].join(', ')})`);
      }
      if (!Array.isArray(manifest.files)) {
        errors.push('manifest.files must be an array');
      }
    }
  }

  const manifestFileMap = new Map();
  let filesChecked = 0;

  if (manifest && Array.isArray(manifest.files)) {
    for (let i = 0; i < manifest.files.length; i++) {
      const rec = manifest.files[i];
      if (!rec || typeof rec !== 'object' || typeof rec.path !== 'string' || rec.path.length === 0) {
        errors.push(`manifest.files[${i}]: invalid entry`);
        continue;
      }
      const p = rec.path;
      if (p === 'manifest.json' || p === 'SHA256SUMS.txt') {
        errors.push(`manifest.files[${i}]: must not list "${p}"`);
        continue;
      }
      if (manifestFileMap.has(p)) {
        errors.push(`manifest.files[${i}]: duplicate path "${p}"`);
        continue;
      }
      manifestFileMap.set(p, rec);

      const actualBuf = entries.get(p);
      if (!actualBuf) {
        errors.push(`Missing manifested file in ZIP: ${p}`);
        continue;
      }

      filesChecked += 1;

      if (!Number.isInteger(rec.bytes) || rec.bytes < 0) {
        errors.push(`manifest.files["${p}"]: invalid byte count ${JSON.stringify(rec.bytes)}`);
      } else if (actualBuf.length !== rec.bytes) {
        errors.push(`Byte size mismatch for "${p}": manifest=${rec.bytes}, actual=${actualBuf.length}`);
      }

      if (typeof rec.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(rec.sha256)) {
        errors.push(`manifest.files["${p}"]: invalid sha256 digest`);
      } else {
        const actualHash = sha256Hex(actualBuf);
        if (actualHash !== rec.sha256.toLowerCase()) {
          errors.push(`SHA-256 mismatch for "${p}": manifest=${rec.sha256.toLowerCase()}, actual=${actualHash}`);
        }
      }
    }

    // Detect unmanifested extra files in ZIP
    for (const zipPath of entries.keys()) {
      if (zipPath === 'manifest.json' || zipPath === 'SHA256SUMS.txt') continue;
      if (!manifestFileMap.has(zipPath)) {
        unmanifestedFiles.push(zipPath);
        errors.push(`Unmanifested extra file in ZIP: ${zipPath}`);
      }
    }
  }

  // Verify SHA256SUMS.txt
  let sha256SumsCount = 0;
  if (sumsBuf) {
    const parsedSums = parseSha256Sums(sumsBuf.toString('utf8'));
    errors.push(...parsedSums.errors);
    sha256SumsCount = parsedSums.map.size;

    const expectedPaths = new Set(['manifest.json', ...manifestFileMap.keys()]);

    // Check every expected path is listed in SHA256SUMS.txt
    for (const expectedPath of expectedPaths) {
      if (!parsedSums.map.has(expectedPath)) {
        errors.push(`SHA256SUMS.txt missing required entry: ${expectedPath}`);
      }
    }

    // Verify every listed entry in SHA256SUMS.txt
    for (const [sumPath, expectedHash] of parsedSums.map.entries()) {
      if (manifest && Array.isArray(manifest.files) && !expectedPaths.has(sumPath)) {
        errors.push(`SHA256SUMS.txt contains unexpected entry not in manifest: ${sumPath}`);
      }
      const actualBuf = entries.get(sumPath);
      if (!actualBuf) {
        errors.push(`SHA256SUMS.txt references missing ZIP file: ${sumPath}`);
        continue;
      }
      const actualHash = sha256Hex(actualBuf);
      if (actualHash !== expectedHash) {
        errors.push(`SHA256SUMS.txt hash mismatch for "${sumPath}": recorded=${expectedHash}, actual=${actualHash}`);
      }
      const mf = manifestFileMap.get(sumPath);
      if (mf && typeof mf.sha256 === 'string' && mf.sha256.toLowerCase() !== expectedHash) {
        errors.push(
          `Hash discrepancy between manifest.json and SHA256SUMS.txt for "${sumPath}"`,
        );
      }
    }
  }

  // Verify operations/ops-ledger.jsonl when present
  const ledgerBuf = entries.get('operations/ops-ledger.jsonl');
  const manifestLv =
    manifest && manifest.ledger_verification && typeof manifest.ledger_verification === 'object'
      ? manifest.ledger_verification
      : null;

  let ledgerSummary = {
    present: false,
    valid: true,
    entry_count: 0,
    tail_hash: null,
    manifest_entry_count: manifestLv?.entry_count ?? null,
    manifest_tail_hash: manifestLv?.tail_hash ?? null,
    errors: [],
  };

  if (ledgerBuf) {
    const ledgerRes = verifyLedgerText(ledgerBuf.toString('utf8'));
    const ledgerErrors = [...ledgerRes.errors];

    if (manifestLv) {
      if (
        manifestLv.entry_count !== undefined &&
        manifestLv.entry_count !== null &&
        manifestLv.entry_count !== ledgerRes.entry_count
      ) {
        ledgerErrors.push(
          `Ledger entry_count mismatch: manifest.ledger_verification=${manifestLv.entry_count}, actual=${ledgerRes.entry_count}`,
        );
      }
      if (manifestLv.tail_hash !== undefined) {
        if (ledgerRes.entry_count === 0) {
          if (manifestLv.tail_hash !== null && manifestLv.tail_hash !== GENESIS_HASH) {
            ledgerErrors.push(
              `Ledger tail_hash mismatch for empty ledger: manifest=${JSON.stringify(manifestLv.tail_hash)}`,
            );
          }
        } else if (manifestLv.tail_hash !== ledgerRes.tail_hash) {
          ledgerErrors.push(
            `Ledger tail_hash mismatch: manifest=${JSON.stringify(manifestLv.tail_hash)}, actual=${JSON.stringify(ledgerRes.tail_hash)}`,
          );
        }
      }
      if (manifestLv.valid === false && ledgerRes.valid === true) {
        ledgerErrors.push('manifest.ledger_verification.valid is false while ops-ledger.jsonl verified clean');
      }
    }

    ledgerSummary = {
      present: true,
      valid: ledgerErrors.length === 0,
      entry_count: ledgerRes.entry_count,
      head_hash: ledgerRes.head_hash,
      tail_hash: ledgerRes.tail_hash,
      manifest_entry_count: manifestLv?.entry_count ?? null,
      manifest_tail_hash: manifestLv?.tail_hash ?? null,
      errors: ledgerErrors,
    };

    for (const le of ledgerErrors) {
      errors.push(`Ledger: ${le}`);
    }
  } else if (manifestLv && typeof manifestLv.entry_count === 'number' && manifestLv.entry_count > 0) {
    const msg = `operations/ops-ledger.jsonl missing from ZIP while manifest.ledger_verification claims ${manifestLv.entry_count} entries`;
    ledgerSummary.valid = false;
    ledgerSummary.errors.push(msg);
    errors.push(`Ledger: ${msg}`);
  }

  return {
    valid: errors.length === 0,
    bundle_path: bundlePath,
    schema: manifest?.schema ?? null,
    bundle_id: manifest?.bundle_id ?? null,
    exported_at: manifest?.exported_at ?? null,
    files_checked: filesChecked,
    manifest_files_count: manifest && Array.isArray(manifest.files) ? manifest.files.length : 0,
    sha256sums_count: sha256SumsCount,
    unmanifested_files: unmanifestedFiles,
    ledger: ledgerSummary,
    errors,
    warnings,
    _manifest: manifest,
  };
}

export function verifyBundle(bundleInput) {
  const bundlePath = typeof bundleInput === 'string' ? bundleInput : null;
  let entries;
  try {
    entries = readZipEntries(bundleInput);
  } catch (err) {
    return {
      valid: false,
      bundle_path: bundlePath,
      schema: null,
      bundle_id: null,
      exported_at: null,
      files_checked: 0,
      manifest_files_count: 0,
      sha256sums_count: 0,
      unmanifested_files: [],
      ledger: {
        present: false,
        valid: false,
        entry_count: 0,
        tail_hash: null,
        manifest_entry_count: null,
        manifest_tail_hash: null,
        errors: [],
      },
      errors: [`ZIP read error: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [],
    };
  }

  const res = verifyLoadedEntries(entries, bundlePath);
  const { _manifest, ...publicResult } = res;
  return publicResult;
}

// ---------------------------------------------------------------------------
// Bundle Inspection (`inspect`)
// ---------------------------------------------------------------------------

function safeJsonFromEntries(entries, entryPath) {
  const buf = entries.get(entryPath);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function parseJsonlBuffer(buf) {
  if (!buf) return [];
  const lines = buf.toString('utf8').split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    try {
      items.push(JSON.parse(line));
    } catch {
      // skip malformed timeline line during inspection
    }
  }
  return items;
}

function extractToolErrorInfo(ev) {
  if (!ev || typeof ev !== 'object') return null;

  const evType = String(ev.type ?? ev.kind ?? ev.event ?? ev.category ?? '').toLowerCase();
  const isToolLike =
    Boolean(ev.tool_name || ev.toolName || ev.tool) ||
    evType.includes('tool');
  if (!isToolLike) return null;

  const toolName =
    ev.tool_name ??
    ev.toolName ??
    ev.tool ??
    (evType.includes('tool') ? ev.name : null);
  if (typeof toolName !== 'string' || !toolName.trim()) return null;

  const errorKind = String(ev.error_kind ?? ev.errorKind ?? '').toLowerCase();
  const status = String(ev.status ?? '').toLowerCase();

  const isSoft =
    ev.soft_error === true ||
    ev.softError === true ||
    errorKind === 'soft' ||
    status === 'soft_error';

  const isHard =
    !isSoft &&
    (ev.hard_error === true ||
      ev.hardError === true ||
      errorKind === 'hard' ||
      ev.is_error === true ||
      ev.isError === true ||
      ev.ok === false ||
      status === 'error' ||
      status === 'failed' ||
      status === 'hard_error' ||
      evType === 'tool_error');

  if (!isSoft && !isHard) return null;

  const message =
    ev.error_message ??
    ev.errorMessage ??
    (typeof ev.error === 'string' ? ev.error : ev.error?.message) ??
    ev.message ??
    ev.detail ??
    null;

  return {
    tool: toolName.trim(),
    kind: isSoft ? 'soft' : 'hard',
    message: typeof message === 'string' ? message.slice(0, 160) : null,
  };
}

function extractTopFailingTools(timelineEvents, limit = 10) {
  const counts = new Map();
  for (const ev of timelineEvents) {
    const info = extractToolErrorInfo(ev);
    if (!info) continue;
    let rec = counts.get(info.tool);
    if (!rec) {
      rec = {
        tool: info.tool,
        total_errors: 0,
        hard_errors: 0,
        soft_errors: 0,
        sample_errors: [],
      };
      counts.set(info.tool, rec);
    }
    rec.total_errors += 1;
    if (info.kind === 'soft') rec.soft_errors += 1;
    else rec.hard_errors += 1;
    if (info.message && rec.sample_errors.length < 3 && !rec.sample_errors.includes(info.message)) {
      rec.sample_errors.push(info.message);
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.total_errors - a.total_errors || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0))
    .slice(0, limit);
}

function normalizeSessionTree(rawTree) {
  if (!rawTree) return { roots: [], flat: [] };

  const flat = [];
  const collectFromNodes = (nodes, depth = 0, parentId = null) => {
    const out = [];
    if (!Array.isArray(nodes)) return out;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const id = node.id ?? node.session_id ?? node.sessionId ?? 'unknown';
      const role = node.role ?? node.agent_role ?? node.agentRole ?? 'unknown';
      const model = node.model ?? node.model_id ?? node.modelId ?? null;
      const moduleId = node.module_id ?? node.moduleId ?? null;
      const stats = node.stats ?? node.summary ?? null;
      const childrenRaw = Array.isArray(node.children) ? node.children : [];
      const children = collectFromNodes(childrenRaw, depth + 1, id);
      const item = {
        id,
        parent_id: node.parent_id ?? node.parentSessionId ?? parentId,
        role,
        model,
        module_id: moduleId,
        status: node.status ?? null,
        stats,
        depth,
        children,
      };
      flat.push({
        id: item.id,
        parent_id: item.parent_id,
        role: item.role,
        model: item.model,
        module_id: item.module_id,
        status: item.status,
        stats: item.stats,
        depth: item.depth,
      });
      out.push(item);
    }
    return out;
  };

  if (Array.isArray(rawTree)) {
    const roots = collectFromNodes(rawTree, 0, null);
    return { roots, flat };
  }
  if (Array.isArray(rawTree.roots)) {
    const roots = collectFromNodes(rawTree.roots, 0, null);
    return { roots, flat };
  }
  if (Array.isArray(rawTree.tree)) {
    const roots = collectFromNodes(rawTree.tree, 0, null);
    return { roots, flat };
  }
  if (Array.isArray(rawTree.sessions)) {
    // Build tree from flat session list using parent_id / parentSessionId
    const byId = new Map();
    const nodes = rawTree.sessions.map((s) => {
      const id = s.id ?? s.session_id ?? s.sessionId ?? 'unknown';
      const clone = { ...s, id, children: Array.isArray(s.children) ? [...s.children] : [] };
      byId.set(id, clone);
      return clone;
    });
    const rootNodes = [];
    for (const node of nodes) {
      const pid = node.parent_id ?? node.parentSessionId ?? null;
      if (pid && byId.has(pid) && pid !== node.id) {
        const parent = byId.get(pid);
        if (!parent.children.some((c) => (c.id ?? c.session_id ?? c.sessionId) === node.id)) {
          parent.children.push(node);
        }
      } else {
        rootNodes.push(node);
      }
    }
    const roots = collectFromNodes(rootNodes, 0, null);
    return { roots, flat };
  }
  if (rawTree.id || rawTree.session_id || rawTree.sessionId) {
    const roots = collectFromNodes([rawTree], 0, null);
    return { roots, flat };
  }
  return { roots: [], flat: [] };
}

function normalizeVerdictValue(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean') return val ? 'PASS' : 'FAIL';
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed ? trimmed.toUpperCase() : null;
  }
  if (typeof val === 'object') {
    const candidate =
      val.verdict ??
      val.status ??
      val.result ??
      (typeof val.passed === 'boolean' ? (val.passed ? 'PASS' : 'FAIL') : undefined) ??
      (typeof val.ok === 'boolean' ? (val.ok ? 'PASS' : 'FAIL') : undefined);
    return normalizeVerdictValue(candidate);
  }
  return String(val).toUpperCase();
}

function summarizeReplayPlan(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps)) {
    return {
      present: false,
      schema: null,
      total_steps: 0,
      mutate_count: 0,
      verify_gate_count: 0,
      other_count: 0,
      replayable_count: 0,
      non_replayable_count: 0,
      by_role: {},
      by_category: {},
    };
  }

  let mutateCount = 0;
  let verifyGateCount = 0;
  let otherCount = 0;
  let replayableCount = 0;
  let nonReplayableCount = 0;
  const byRole = {};
  const byCategory = {};

  for (const step of plan.steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.kind === 'mutate') mutateCount += 1;
    else if (step.kind === 'verify_gate') verifyGateCount += 1;
    else otherCount += 1;

    if (step.replayable === true) replayableCount += 1;
    else nonReplayableCount += 1;

    const role = step.role || 'unknown';
    byRole[role] = (byRole[role] ?? 0) + 1;
    const cat = step.category || 'uncategorized';
    byCategory[cat] = (byCategory[cat] ?? 0) + 1;
  }

  return {
    present: true,
    schema: plan.schema ?? null,
    source: plan.source ?? null,
    project_cwd: plan.project_cwd ?? null,
    generated_at: plan.generated_at ?? null,
    total_steps: plan.steps.length,
    mutate_count: mutateCount,
    verify_gate_count: verifyGateCount,
    other_count: otherCount,
    replayable_count: replayableCount,
    non_replayable_count: nonReplayableCount,
    by_role: byRole,
    by_category: byCategory,
  };
}

function mergePromptHashes(reproCase, manifest) {
  const out = {};
  const sources = [
    manifest?.environment?.prompt_hashes,
    manifest?.environment?.promptHashes,
    reproCase?.prompt_hashes,
  ];
  for (const src of sources) {
    if (src && typeof src === 'object' && !Array.isArray(src)) {
      for (const [k, v] of Object.entries(src)) {
        if (typeof v === 'string') out[k] = v;
      }
    }
  }
  return out;
}

function uniqueSorted(values) {
  return [...new Set(values.filter((v) => typeof v === 'string' && v.trim().length > 0))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

export function inspectBundle(bundleInput) {
  const bundlePath = typeof bundleInput === 'string' ? bundleInput : null;
  const entries = readZipEntries(bundleInput);
  const verification = verifyLoadedEntries(entries, bundlePath);
  const manifest = verification._manifest;

  if (!manifest) {
    throw new Error(
      `Cannot inspect bundle: manifest.json missing or invalid (${verification.errors.join('; ')})`,
    );
  }

  const reproCase = safeJsonFromEntries(entries, 'repro/repro-case.json');
  const rawTree = safeJsonFromEntries(entries, 'sessions/tree.json');
  const replayPlan = safeJsonFromEntries(entries, 'operations/replay-plan.json');
  const timelineEvents = parseJsonlBuffer(entries.get('timeline.jsonl'));

  const sessionTree = normalizeSessionTree(rawTree);
  const topFailingTools = extractTopFailingTools(timelineEvents, 10);
  const replaySummary = summarizeReplayPlan(replayPlan);
  const promptHashes = mergePromptHashes(reproCase, manifest);

  const rolesFromTree = sessionTree.flat.map((s) => s.role).filter((r) => r && r !== 'unknown');
  const modelsFromTree = sessionTree.flat.map((s) => s.model).filter(Boolean);
  const rolesUsed = uniqueSorted(
    Array.isArray(reproCase?.roles_used) && reproCase.roles_used.length > 0
      ? reproCase.roles_used
      : rolesFromTree,
  );
  const modelsUsed = uniqueSorted(
    Array.isArray(reproCase?.models_used) && reproCase.models_used.length > 0
      ? reproCase.models_used
      : modelsFromTree,
  );

  const rawSummary = manifest.summary && typeof manifest.summary === 'object' ? manifest.summary : {};
  const kpis = {
    assistantTurns: Number(rawSummary.assistantTurns ?? 0),
    totalTokens: Number(rawSummary.totalTokens ?? 0),
    cacheHitRate: Number(rawSummary.cacheHitRate ?? 0),
    costTotal: Number(rawSummary.costTotal ?? 0),
    durationMs: Number(rawSummary.durationMs ?? 0),
    toolCalls: Number(rawSummary.toolCalls ?? 0),
    toolHardErrors: Number(rawSummary.toolHardErrors ?? 0),
    toolSoftErrors: Number(rawSummary.toolSoftErrors ?? 0),
    toolSuccessRate: Number(rawSummary.toolSuccessRate ?? 0),
    circuitBreakerCount: Number(rawSummary.circuitBreakerCount ?? 0),
    compactionCount: Number(rawSummary.compactionCount ?? 0),
    abortedTurns: Number(rawSummary.abortedTurns ?? 0),
    errorTurns: Number(rawSummary.errorTurns ?? 0),
  };

  const rawVerdicts =
    manifest.verdicts && typeof manifest.verdicts === 'object'
      ? manifest.verdicts
      : reproCase?.baseline_verdicts && typeof reproCase.baseline_verdicts === 'object'
        ? reproCase.baseline_verdicts
        : {};

  const verdicts = {};
  for (const [k, v] of Object.entries(rawVerdicts)) {
    verdicts[k] = {
      status: normalizeVerdictValue(v),
      raw: v,
    };
  }

  return {
    bundle: {
      path: bundlePath,
      schema: manifest.schema ?? null,
      bundle_id: manifest.bundle_id ?? null,
      exported_at: manifest.exported_at ?? null,
      scope: manifest.scope ?? null,
      valid: verification.valid,
      verification_errors: verification.errors,
    },
    project: manifest.project ?? {},
    environment: manifest.environment ?? {},
    prompt_hashes: promptHashes,
    roles_used: rolesUsed,
    models_used: modelsUsed,
    kpis,
    verdicts,
    sessions: {
      count: manifest.sessions_count ?? sessionTree.flat.length,
      tree: sessionTree.roots,
      flat: sessionTree.flat,
    },
    timeline: {
      event_count: timelineEvents.length || Number(manifest.timeline_events_count ?? 0),
      top_failing_tools: topFailingTools,
    },
    replay_plan: replaySummary,
    ledger: verification.ledger,
    repro: reproCase
      ? {
          schema: reproCase.schema ?? null,
          case_id: reproCase.case_id ?? null,
          initial_prompts: reproCase.initial_prompts ?? [],
          target_pages: reproCase.target_pages ?? [],
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Bundle Diff (`diff`)
// ---------------------------------------------------------------------------

function roundMetric(n) {
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(6));
}

function diffNumber(baseline, candidate) {
  const b = Number(baseline ?? 0);
  const c = Number(candidate ?? 0);
  const delta = roundMetric(c - b);
  const pctChange = b === 0 ? (c === 0 ? 0 : null) : Number((((c - b) / Math.abs(b)) * 100).toFixed(2));
  return {
    baseline: b,
    candidate: c,
    delta,
    pct_change: pctChange,
  };
}

function diffStringSet(baselineArr, candidateArr) {
  const bSet = new Set(baselineArr);
  const cSet = new Set(candidateArr);
  const added = [...cSet].filter((x) => !bSet.has(x)).sort();
  const removed = [...bSet].filter((x) => !cSet.has(x)).sort();
  const unchanged = [...bSet].filter((x) => cSet.has(x)).sort();
  return {
    baseline: [...bSet].sort(),
    candidate: [...cSet].sort(),
    added,
    removed,
    unchanged,
  };
}

function verdictRank(status) {
  if (!status) return null;
  const s = String(status).trim().toUpperCase();
  if (['PASS', 'PASSED', 'OK', 'APPROVED', 'CLEAN', 'SUCCESS'].includes(s)) return 3;
  if (['WARN', 'WARNING', 'PASS_WITH_WARNINGS', 'CONDITIONAL', 'CONDITIONAL_PASS', 'PARTIAL'].includes(s)) return 2;
  if (['FAIL', 'FAILED', 'ERROR', 'REJECTED', 'BLOCKED', 'CRITICAL'].includes(s)) return 1;
  return null;
}

function classifyVerdictChange(baselineStatus, candidateStatus) {
  const b = baselineStatus ?? null;
  const c = candidateStatus ?? null;
  if (b === c) return 'UNCHANGED';
  const bRank = verdictRank(b);
  const cRank = verdictRank(c);
  if (bRank !== null && cRank !== null) {
    if (cRank > bRank) return 'IMPROVED';
    if (cRank < bRank) return 'REGRESSED';
    return 'CHANGED';
  }
  return 'CHANGED';
}

export function diffBundles(baselineInput, candidateInput) {
  const base = inspectBundle(baselineInput);
  const cand = inspectBundle(candidateInput);

  const baseTotalErrors = base.kpis.toolHardErrors + base.kpis.toolSoftErrors;
  const candTotalErrors = cand.kpis.toolHardErrors + cand.kpis.toolSoftErrors;

  const kpis = {
    assistantTurns: diffNumber(base.kpis.assistantTurns, cand.kpis.assistantTurns),
    totalTokens: diffNumber(base.kpis.totalTokens, cand.kpis.totalTokens),
    cacheHitRate: diffNumber(base.kpis.cacheHitRate, cand.kpis.cacheHitRate),
    costTotal: diffNumber(base.kpis.costTotal, cand.kpis.costTotal),
    durationMs: diffNumber(base.kpis.durationMs, cand.kpis.durationMs),
    toolCalls: diffNumber(base.kpis.toolCalls, cand.kpis.toolCalls),
    toolHardErrors: diffNumber(base.kpis.toolHardErrors, cand.kpis.toolHardErrors),
    toolSoftErrors: diffNumber(base.kpis.toolSoftErrors, cand.kpis.toolSoftErrors),
    toolTotalErrors: diffNumber(baseTotalErrors, candTotalErrors),
    toolSuccessRate: diffNumber(base.kpis.toolSuccessRate, cand.kpis.toolSuccessRate),
    circuitBreakerCount: diffNumber(base.kpis.circuitBreakerCount, cand.kpis.circuitBreakerCount),
    compactionCount: diffNumber(base.kpis.compactionCount, cand.kpis.compactionCount),
    abortedTurns: diffNumber(base.kpis.abortedTurns, cand.kpis.abortedTurns),
    errorTurns: diffNumber(base.kpis.errorTurns, cand.kpis.errorTurns),
  };

  // Prompt hash diffs
  const promptKeys = uniqueSorted([
    ...Object.keys(base.prompt_hashes),
    ...Object.keys(cand.prompt_hashes),
  ]);
  const promptEntries = [];
  const promptChanged = [];
  const promptAdded = [];
  const promptRemoved = [];
  const promptUnchanged = [];

  for (const key of promptKeys) {
    const bHash = base.prompt_hashes[key] ?? null;
    const cHash = cand.prompt_hashes[key] ?? null;
    let status;
    if (bHash === null && cHash !== null) {
      status = 'ADDED';
      promptAdded.push(key);
    } else if (bHash !== null && cHash === null) {
      status = 'REMOVED';
      promptRemoved.push(key);
    } else if (bHash !== cHash) {
      status = 'CHANGED';
      promptChanged.push(key);
    } else {
      status = 'UNCHANGED';
      promptUnchanged.push(key);
    }
    promptEntries.push({
      path: key,
      status,
      baseline_hash: bHash,
      candidate_hash: cHash,
    });
  }

  // Role & model changes
  const roles = diffStringSet(base.roles_used, cand.roles_used);
  const models = diffStringSet(base.models_used, cand.models_used);

  // Verdict diffs
  const extraGates = uniqueSorted([
    ...Object.keys(base.verdicts),
    ...Object.keys(cand.verdicts),
  ]).filter((g) => !CANONICAL_VERDICT_GATES.includes(g));
  const allGates = [...CANONICAL_VERDICT_GATES, ...extraGates];

  const verdictEntries = [];
  const verdictMap = {};
  const verdictSummary = { improved: 0, regressed: 0, changed: 0, unchanged: 0, has_regressions: false };

  for (const gate of allGates) {
    const bStatus = base.verdicts[gate]?.status ?? null;
    const cStatus = cand.verdicts[gate]?.status ?? null;
    const status = classifyVerdictChange(bStatus, cStatus);
    const entry = { gate, baseline: bStatus, candidate: cStatus, status };
    verdictEntries.push(entry);
    verdictMap[gate] = entry;
    if (status === 'IMPROVED') verdictSummary.improved += 1;
    else if (status === 'REGRESSED') verdictSummary.regressed += 1;
    else if (status === 'CHANGED') verdictSummary.changed += 1;
    else verdictSummary.unchanged += 1;
  }
  verdictSummary.has_regressions = verdictSummary.regressed > 0;

  return {
    baseline: {
      path: base.bundle.path,
      bundle_id: base.bundle.bundle_id,
      exported_at: base.bundle.exported_at,
      project: base.project,
      valid: base.bundle.valid,
    },
    candidate: {
      path: cand.bundle.path,
      bundle_id: cand.bundle.bundle_id,
      exported_at: cand.bundle.exported_at,
      project: cand.project,
      valid: cand.bundle.valid,
    },
    kpis,
    prompt_hashes: {
      changed: promptChanged,
      added: promptAdded,
      removed: promptRemoved,
      unchanged: promptUnchanged,
      entries: promptEntries,
    },
    roles_and_models: {
      roles,
      models,
    },
    verdicts: {
      summary: verdictSummary,
      by_gate: verdictMap,
      entries: verdictEntries,
    },
  };
}

// ---------------------------------------------------------------------------
// Bundle Replay (`replay`)
// ---------------------------------------------------------------------------

const CWD_KEYS = new Set(['cwd', 'workspacePath', 'workspace_path']);

function rewriteCwdDeep(value, targetCwd) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => rewriteCwdDeep(item, targetCwd));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (targetCwd && CWD_KEYS.has(k) && typeof v === 'string') {
        out[k] = targetCwd;
      } else {
        out[k] = rewriteCwdDeep(v, targetCwd);
      }
    }
    return out;
  }
  return value;
}

function buildStepUrl(daemonUrl, endpoint, queryObj, targetCwd) {
  const base = daemonUrl.replace(/\/+$/, '');
  const rel = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = new URL(rel, `${base}/`);

  // Rewrite existing query params on endpoint if targetCwd is provided
  if (targetCwd) {
    for (const key of CWD_KEYS) {
      if (url.searchParams.has(key)) {
        url.searchParams.set(key, targetCwd);
      }
    }
  }

  if (queryObj && typeof queryObj === 'object') {
    for (const [k, rawVal] of Object.entries(queryObj)) {
      if (rawVal === undefined || rawVal === null) continue;
      if (Array.isArray(rawVal)) {
        url.searchParams.delete(k);
        for (const item of rawVal) {
          if (item === undefined || item === null) continue;
          url.searchParams.append(k, targetCwd && CWD_KEYS.has(k) ? targetCwd : String(item));
        }
      } else {
        const val = targetCwd && CWD_KEYS.has(k) ? targetCwd : String(rawVal);
        url.searchParams.set(k, val);
      }
    }
  }

  return url.toString();
}

function extractObservedVerdict(json) {
  if (!json || typeof json !== 'object') return null;
  const raw =
    json.verdict ??
    json.result?.verdict ??
    json.summary?.verdict ??
    json.audit?.verdict ??
    json.report?.verdict ??
    json.data?.verdict ??
    null;
  return normalizeVerdictValue(raw);
}

async function fetchJsonSafe(fetchImpl, url, init = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const rawText = await res.text();
    let json = null;
    if (rawText.trim().length > 0) {
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    }
    return { ok: true, status: res.status, httpOk: res.ok, json, rawText };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function exportVideoScript(bundleInput, options = {}) {
  const bundlePath = typeof bundleInput === 'string' ? bundleInput : null;
  const allowUnverified = Boolean(options.allowUnverified);

  let entries;
  let verification;
  try {
    entries = readZipEntries(bundleInput);
    const vLoaded = verifyLoadedEntries(entries, bundlePath);
    const { _manifest, ...vPublic } = vLoaded;
    verification = vPublic;
  } catch (err) {
    return {
      ok: false,
      exit_code: 1,
      error: `ZIP read error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!verification.valid && !allowUnverified) {
    return {
      ok: false,
      exit_code: 1,
      reason: 'bundle_verification_failed',
      bundle_id: verification.bundle_id,
      verification,
      error: `Refusing to export video script from tampered/invalid bundle (pass --allow-unverified to override): ${verification.errors.join('; ')}`,
    };
  }

  return exportVideoScriptFromLoaded(entries, verification, bundlePath, options);
}

function parseSkipEndpoints(input) {
  if (!input) return new Set();
  if (Array.isArray(input)) {
    return new Set(input.map((s) => String(s).trim()).filter(Boolean));
  }
  return new Set(
    String(input)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function appendEventJsonl(filePath, event) {
  if (!filePath) return;
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.appendFileSync(resolved, `${JSON.stringify(event)}\n`, 'utf8');
}

function isCanvasMutatingStep(step) {
  if (step.kind !== 'mutate') return false;
  const ep = String(step.endpoint ?? '');
  if (
    ep.startsWith('/api/eda/sch/block-commit') ||
    ep.startsWith('/api/eda/sch/place') ||
    ep.startsWith('/api/eda/sch/connect') ||
    ep.startsWith('/api/eda/sch/edit') ||
    ep.startsWith('/api/eda/sch/tidy') ||
    ep.startsWith('/api/eda/pcb/board-outline') ||
    ep.startsWith('/api/eda/pcb/patch') ||
    ep.startsWith('/api/eda/pcb/apply')
  ) {
    return true;
  }
  if (ep === '/api/eda/pcb/tools/run') {
    const body = step.body && typeof step.body === 'object' ? step.body : null;
    if (!body) return true;
    if (body.read_only === true) return false;
    const toolId = typeof body.tool_id === 'string' ? body.tool_id : typeof body.tool === 'string' ? body.tool : '';
    if (toolId) {
      return !/^(inspect\.|probe\.|diag\.|check\.|stats\.|export\.)/i.test(toolId);
    }
    const script = typeof body.script === 'string' ? body.script : '';
    if (
      script &&
      !/\b(create|modify|delete|move|moveParts|rotate|remove|place|setAttribute|setState_\w*|importChanges|applyPatch|update)\b/i.test(
        script,
      )
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function buildFollowCameraScript(step, phase = 'post') {
  const ep = String(step.endpoint ?? '');
  const body = step.body && typeof step.body === 'object' ? step.body : null;
  const targetPage =
    ep.startsWith('/api/eda/sch/') && typeof body?.target_page === 'string' && body.target_page.trim()
      ? body.target_page.trim()
      : null;
  const isImport = ep === '/api/eda/pcb/tools/run' && body?.tool_id === 'cli.import_changes';
  const switchToPcb =
    phase === 'pre'
      ? (ep.startsWith('/api/eda/pcb/board-outline') ||
          ep.startsWith('/api/eda/pcb/patch') ||
          (ep === '/api/eda/pcb/tools/run' && !isImport))
      : (isImport ||
          ep.startsWith('/api/eda/pcb/board-outline') ||
          ep.startsWith('/api/eda/pcb/patch') ||
          ep === '/api/eda/pcb/tools/run');
  // Camera zooms BEFORE drawing starts (`pre`) so viewers see the active area ahead of time;
  // `post` also re-frames after new geometry expands the canvas bounds.
  const shouldZoom = true;

  const targetPageJson = JSON.stringify(targetPage);
  const switchPcbFlag = switchToPcb ? 'true' : 'false';
  const shouldZoomFlag = shouldZoom ? 'true' : 'false';
  const mmToMil = (mm) => mm / 0.0254;
  const zoomBox =
    ep === '/api/eda/pcb/board-outline' &&
    Number.isFinite(Number(body?.width_mm)) &&
    Number.isFinite(Number(body?.height_mm))
      ? {
          left: mmToMil(Number(body.origin_x_mm ?? 0) - 4),
          right: mmToMil(Number(body.origin_x_mm ?? 0) + Number(body.width_mm) + 4),
          top: mmToMil(Number(body.origin_y_mm ?? 0) + Number(body.height_mm) + 4),
          bottom: mmToMil(Number(body.origin_y_mm ?? 0) - 4),
        }
      : null;
  const zoomBoxJson = JSON.stringify(zoomBox);
  return `
const ctrl = eda.dmt_EditorControl;
const sel = eda.dmt_SelectControl;
const targetPage = ${targetPageJson};
const wantPcb = ${switchPcbFlag};
const shouldZoom = ${shouldZoomFlag};
const zoomBox = ${zoomBoxJson};
let targetUuid = null;
if (targetPage && eda.dmt_Schematic && typeof eda.dmt_Schematic.getAllSchematicPagesInfo === 'function') {
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => []);
  const hit = Array.isArray(pages) ? pages.find((p) => p && (p.name === targetPage || p.pageName === targetPage)) : null;
  if (hit && hit.uuid) targetUuid = hit.uuid;
} else if (wantPcb && eda.dmt_Pcb && typeof eda.dmt_Pcb.getAllPcbsInfo === 'function') {
  const cur0 = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
  if (!cur0 || Number(cur0.documentType) !== 3) {
    const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
    if (Array.isArray(pcbs) && pcbs[0] && pcbs[0].uuid) targetUuid = pcbs[0].uuid;
  }
}
if (targetUuid && ctrl && typeof ctrl.openDocument === 'function') {
  const cur0 = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
  if (!cur0 || cur0.uuid !== targetUuid) {
    const openRes = await ctrl.openDocument(targetUuid).catch(() => undefined);
    if (typeof openRes === 'string' && openRes.trim() && typeof ctrl.activateDocument === 'function') {
      await ctrl.activateDocument(openRes.trim()).catch(() => {});
    }
    if (typeof ctrl.waitForDocumentReady === 'function') {
      await ctrl.waitForDocumentReady(targetUuid, 6000).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 180));
  }
}
const cur = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
const tabId = cur && cur.tabId ? cur.tabId : undefined;
if (shouldZoom && ctrl) {
  if (zoomBox && typeof ctrl.zoomToRegion === 'function') {
    await ctrl.zoomToRegion(zoomBox.left, zoomBox.right, zoomBox.top, zoomBox.bottom, tabId).catch(() =>
      ctrl.zoomToAllPrimitives ? ctrl.zoomToAllPrimitives(tabId).catch(() => {}) : undefined,
    );
  } else if (typeof ctrl.zoomToAllPrimitives === 'function') {
    await ctrl.zoomToAllPrimitives(tabId).catch(() => ctrl.zoomToAllPrimitives().catch(() => {}));
  }
}
return { ok: true, docType: cur ? cur.documentType : null, uuid: cur ? cur.uuid : null };
`;
}

async function fetchLivePcbNets(fetchImpl, daemonUrl, getIdentityToken, timeoutMs) {
  const camTokRes = await getIdentityToken('pcb_floorplan', null);
  if (!camTokRes.ok) return [];
  const res = await fetchJsonSafe(
    fetchImpl,
    `${daemonUrl}/api/eda/pcb/tools/run`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-eda-identity-token': camTokRes.token,
      },
      body: JSON.stringify({
        mode: 'cli_script',
        read_only: true,
        script: `
          const pads = await eda.pcb_PrimitivePad.getAll().catch(() => []);
          const set = new Set();
          for (const p of (Array.isArray(pads) ? pads : [])) {
            const n = typeof p.getState_Net === 'function' ? p.getState_Net() : null;
            if (n && typeof n === 'string' && n.trim()) set.add(n.trim());
          }
          if (set.size === 0 && eda.pcb_Net && typeof eda.pcb_Net.getAllNetsName === 'function') {
            const ns = await eda.pcb_Net.getAllNetsName().catch(() => []);
            for (const n of (Array.isArray(ns) ? ns : [])) if (n) set.add(String(n));
          }
          return { ok: true, nets: Array.from(set) };
        `,
      }),
    },
    Math.min(timeoutMs, 15000),
  );
  const nets = res.json?.result?.value?.nets;
  return Array.isArray(nets) ? nets.filter((n) => typeof n === 'string' && n.trim()) : [];
}

function normalizeAnonNetsInBody(step, body, liveNets) {
  if (!body || typeof body !== 'object') return body;
  if (String(step.endpoint ?? '') !== '/api/eda/pcb/tools/run') return body;
  const toolId = typeof body.tool_id === 'string' ? body.tool_id : '';
  const params = body.params && typeof body.params === 'object' ? body.params : null;
  if (!params || !Array.isArray(params.nets)) return body;
  const isAnon = (n) => /^\$\d*N\d+$/i.test(String(n));
  if (!params.nets.some(isAnon)) return body;

  if (toolId === 'route.rust_3d') {
    const liveNonGnd = Array.isArray(liveNets) ? liveNets.filter((n) => n && n !== 'GND') : [];
    const nextNets = liveNonGnd.length > 0 ? liveNonGnd : params.nets.filter((n) => !isAnon(n));
    return { ...body, params: { ...params, nets: nextNets } };
  }
  if (toolId === 'route.ripup_nets') {
    const namedOnly = params.nets.filter((n) => !isAnon(n));
    return { ...body, params: { ...params, nets: namedOnly } };
  }
  return body;
}

export function compileReplayBundle(bundleInput, options = {}) {
  const bundlePath = typeof bundleInput === 'string' ? bundleInput : null;
  const allowUnverified = Boolean(options.allowUnverified);
  const recompile = Boolean(options.recompile);
  const outPath = typeof options.outPath === 'string' && options.outPath.trim() ? options.outPath.trim() : null;

  const entries = readZipEntries(bundleInput);
  const vLoaded = verifyLoadedEntries(entries, bundlePath);
  const { _manifest, ...verification } = vLoaded;

  if (!verification.valid && !allowUnverified) {
    return {
      ok: false,
      exit_code: 1,
      error: `Refusing to compile tampered/invalid bundle (pass --allow-unverified to override): ${verification.errors.join('; ')}`,
      verification,
    };
  }

  const existing = !recompile ? safeJsonFromEntries(entries, 'operations/canvas-replay.json') : null;
  const source =
    existing && existing.schema === CANVAS_REPLAY_SCHEMA ? 'embedded_v2' : 'compiled_offline';
  const replay =
    source === 'embedded_v2' ? existing : compileCanvasReplayV2FromEntries(entries, verification);

  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(replay, null, 2), 'utf8');
  }

  return {
    ok: true,
    exit_code: 0,
    source,
    out_path: outPath,
    verification,
    replay,
  };
}

export async function replayBundle(bundleInput, options = {}) {
  const bundlePath = typeof bundleInput === 'string' ? bundleInput : null;
  const live = Boolean(options.live);
  const track =
    options.track === 'beauty' || options.track === 'director' ? options.track : null;
  const forceToolCompat = Boolean(options.forceToolCompat);
  const allowUnverified = Boolean(options.allowUnverified);
  const stopOnDrift = Boolean(options.stopOnDrift);
  const targetCwd = options.targetCwd || undefined;
  const reportPath = options.reportPath || undefined;
  const onlyMutate = Boolean(options.onlyMutate);
  const canvasOnly = Boolean(options.canvasOnly);
  const followCamera = Boolean(options.followCamera);
  const normalizeAnonNets = Boolean(options.normalizeAnonNets);
  const fromStep =
    options.fromStep !== undefined && options.fromStep !== null && options.fromStep !== ''
      ? Number(options.fromStep)
      : null;
  const toStep =
    options.toStep !== undefined && options.toStep !== null && options.toStep !== ''
      ? Number(options.toStep)
      : null;
  const skipEndpoints = parseSkipEndpoints(options.skipEndpoints);
  const delayMs = Math.max(0, Number(options.delayMs ?? 0) || 0);
  const errorHoldMs = Math.max(0, Number(options.errorHoldMs ?? 0) || 0);
  const eventsOut = options.eventsOut || undefined;
  const sleepImpl =
    typeof options.sleepImpl === 'function'
      ? options.sleepImpl
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const onStep = typeof options.onStep === 'function' ? options.onStep : null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.round(rawTimeout)
      : live
        ? 180000
        : 30000;
  const daemonUrl = options.daemon
    ? String(options.daemon).replace(/\/+$/, '')
    : live
      ? DEFAULT_DAEMON_URL
      : null;

  const warnings = [];

  // 1. Pre-flight verification
  let entries;
  let verification;
  try {
    entries = readZipEntries(bundleInput);
    const vLoaded = verifyLoadedEntries(entries, bundlePath);
    const { _manifest, ...vPublic } = vLoaded;
    verification = vPublic;
  } catch (err) {
    verification = {
      valid: false,
      bundle_path: bundlePath,
      schema: null,
      bundle_id: null,
      exported_at: null,
      files_checked: 0,
      manifest_files_count: 0,
      sha256sums_count: 0,
      unmanifested_files: [],
      ledger: { present: false, valid: false, entry_count: 0, tail_hash: null, errors: [] },
      errors: [`ZIP read error: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [],
    };
    entries = null;
  }

  if (!verification.valid && !allowUnverified) {
    return {
      ok: false,
      aborted: true,
      exit_code: 1,
      reason: 'bundle_verification_failed',
      mode: live ? 'live' : 'dry-run',
      bundle_id: verification.bundle_id,
      verification,
      warnings,
      error: `Refusing to replay tampered/invalid bundle (pass --allow-unverified to override): ${verification.errors.join('; ')}`,
      steps: [],
    };
  }

  if (!verification.valid && allowUnverified) {
    warnings.push('Bundle failed verification; proceeding due to --allow-unverified');
  }

  if (!entries) {
    return {
      ok: false,
      aborted: true,
      exit_code: 1,
      reason: 'zip_unreadable',
      mode: live ? 'live' : 'dry-run',
      bundle_id: null,
      verification,
      warnings,
      error: `Cannot read ZIP entries: ${verification.errors.join('; ')}`,
      steps: [],
    };
  }

  const writeReportIfNeeded = (result) => {
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    }
    return result;
  };

  // 1b. Cross-version v2 track replay (`--track beauty|director`)
  if (track) {
    const existingV2 = safeJsonFromEntries(entries, 'operations/canvas-replay.json');
    const replayV2 =
      existingV2 && existingV2.schema === CANVAS_REPLAY_SCHEMA
        ? existingV2
        : compileCanvasReplayV2FromEntries(entries, verification);
    const executionMode =
      track === 'beauty' &&
      replayV2.version_contract?.execution_mode === 'native_ir' &&
      !forceToolCompat
        ? 'native_ir'
        : 'tool_compat';

    if (track === 'beauty') {
      if (!live) {
        const shots =
          executionMode === 'native_ir'
            ? replayV2.tracks?.beauty || []
            : replayV2.tracks?.beauty_tool_compat || replayV2.tracks?.beauty || [];
        return writeReportIfNeeded({
          ok: true,
          aborted: false,
          exit_code: 0,
          mode: 'dry-run',
          schema: CANVAS_REPLAY_SCHEMA,
          bundle_id: replayV2.bundle_id ?? verification.bundle_id,
          track,
          execution_mode: executionMode,
          preflight: {
            pages: replayV2.preflight?.pages?.length || 0,
            modules: replayV2.preflight?.modules?.length || 0,
            sandbox_overrides: replayV2.preflight?.sandbox_overrides?.length || 0,
            has_pcb_constraints: Boolean(replayV2.preflight?.pcb_constraints_yaml),
          },
          summary: {
            total: shots.length,
            mutate_count: shots.length,
            verify_gate_count: 0,
            replayable: shots.length,
            skipped: 0,
            executed: 0,
            matched: 0,
            drifted: 0,
            failed: 0,
            not_run: 0,
          },
          verification,
          warnings,
          steps: shots.map((s, idx) => ({
            step: s.shot ?? idx + 1,
            kind: executionMode === 'native_ir' ? 'native_ir' : 'mutate',
            role: s.role ?? 'pcb_floorplan',
            method: executionMode === 'native_ir' ? 'CLI' : String(s.method || 'POST').toUpperCase(),
            endpoint: executionMode === 'native_ir' ? s.op || 'native' : s.endpoint || '',
            label: s.label || s.op || s.endpoint || '',
            nets_policy: s.nets_policy ?? null,
            normalized: s.normalized ?? null,
            replayable: true,
            expected_ok: true,
            outcome: 'DRY_RUN',
          })),
        });
      }

      const v2Res = await runCanvasReplayV2(replayV2, {
        daemon: daemonUrl || DEFAULT_DAEMON_URL,
        controlSecret: options.controlSecret,
        targetCwd,
        delayMs,
        errorHoldMs,
        timeoutMs,
        followCamera: options.followCamera !== false,
        track: 'beauty',
        forceToolCompat,
        eventsOut,
        fetchImpl,
        sleepImpl,
        onStep,
      });
      return writeReportIfNeeded({
        ...v2Res,
        aborted: false,
        bundle_id: replayV2.bundle_id ?? verification.bundle_id,
        daemon: daemonUrl || DEFAULT_DAEMON_URL,
        target_cwd: targetCwd ?? null,
        verification,
        warnings,
      });
    }
    // track === 'director': keep full drama beats via replay-plan.json below (with preflight info attached)
    warnings.push(
      `Director track preserves ${replayV2.tracks?.director?.drama?.length ?? 0} drama beat(s) (errors/breakers/compactions) via replay-plan.json`,
    );
  }

  const plan = safeJsonFromEntries(entries, 'operations/replay-plan.json');
  if (!plan || !Array.isArray(plan.steps)) {
    return {
      ok: false,
      aborted: true,
      exit_code: 1,
      reason: 'missing_replay_plan',
      mode: live ? 'live' : 'dry-run',
      bundle_id: verification.bundle_id,
      verification,
      warnings,
      error: 'Bundle is missing a valid operations/replay-plan.json',
      steps: [],
    };
  }

  const manifest = safeJsonFromEntries(entries, 'manifest.json');

  const selectedPlanSteps = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const stepNum = step.step ?? i + 1;
    if (canvasOnly && !isCanvasMutatingStep(step)) continue;
    if (onlyMutate && step.kind !== 'mutate') continue;
    if (fromStep !== null && Number.isFinite(fromStep) && stepNum < fromStep) continue;
    if (toStep !== null && Number.isFinite(toStep) && stepNum > toStep) continue;
    if (skipEndpoints.has(String(step.endpoint ?? ''))) continue;
    selectedPlanSteps.push({ step, stepNum });
  }

  // 2. Dry-run mode
  if (!live) {
    let health = null;
    if (daemonUrl) {
      const healthUrl = `${daemonUrl}/health`;
      const hRes = await fetchJsonSafe(fetchImpl, healthUrl, { method: 'GET' }, Math.min(timeoutMs, 10000));
      health = hRes.ok
        ? { url: healthUrl, reachable: true, status: hRes.status, ok: hRes.httpOk, body: hRes.json ?? hRes.rawText }
        : { url: healthUrl, reachable: false, status: null, ok: false, error: hRes.error };
    }

    let mutateCount = 0;
    let verifyGateCount = 0;
    let replayableCount = 0;
    let skippedCount = 0;

    const previewSteps = selectedPlanSteps.map(({ step, stepNum }) => {
      if (step.kind === 'mutate') mutateCount += 1;
      else if (step.kind === 'verify_gate') verifyGateCount += 1;
      if (step.replayable === true) replayableCount += 1;
      else skippedCount += 1;

      const rec = {
        step: stepNum,
        kind: step.kind ?? 'unknown',
        category: step.category ?? null,
        role: step.role ?? null,
        module_id: step.module_id ?? null,
        method: (step.method || 'POST').toUpperCase(),
        endpoint: step.endpoint ?? '',
        tool_name: step.tool_name ?? null,
        replayable: Boolean(step.replayable),
        skip_reason: step.skip_reason ?? null,
        expected_status: step.expected_status ?? null,
        expected_ok: step.expected_ok ?? null,
        expected_verdict: step.expected_verdict ?? null,
        outcome: step.replayable ? 'DRY_RUN' : 'SKIPPED',
      };
      appendEventJsonl(eventsOut, { ts: new Date().toISOString(), mode: 'dry-run', ...rec });
      return rec;
    });

    return writeReportIfNeeded({
      ok: true,
      aborted: false,
      exit_code: 0,
      mode: 'dry-run',
      bundle_id: verification.bundle_id,
      plan_schema: plan.schema ?? null,
      daemon: daemonUrl,
      target_cwd: targetCwd ?? null,
      health,
      verification,
      warnings,
      summary: {
        total: previewSteps.length,
        mutate_count: mutateCount,
        verify_gate_count: verifyGateCount,
        replayable: replayableCount,
        skipped: skippedCount,
        executed: 0,
        matched: 0,
        drifted: 0,
        failed: 0,
        not_run: 0,
      },
      steps: previewSteps,
    });
  }

  // 3. Live replay mode
  const controlSecret =
    options.controlSecret !== undefined
      ? String(options.controlSecret)
      : String(process.env.EDA_CONTROL_SECRET ?? '');

  if (!controlSecret.trim()) {
    return {
      ok: false,
      aborted: true,
      exit_code: 1,
      reason: 'missing_control_secret',
      mode: 'live',
      bundle_id: verification.bundle_id,
      daemon: daemonUrl,
      target_cwd: targetCwd ?? null,
      verification,
      warnings,
      error: 'Live replay requires a control secret: pass --control-secret <secret> or set EDA_CONTROL_SECRET',
      steps: [],
    };
  }

  const tokenCache = new Map();
  const tokensRegistered = [];
  const replayRunId = crypto.randomBytes(4).toString('hex');
  const effectiveRegisterCwd = targetCwd || plan.project_cwd || manifest?.project?.cwd || undefined;

  async function getIdentityToken(role, moduleId) {
    const normalizedRole = typeof role === 'string' && role.trim() ? role.trim() : 'general';
    const normalizedModule = typeof moduleId === 'string' && moduleId.trim() ? moduleId.trim() : null;
    const cacheKey = `${normalizedRole}::${normalizedModule ?? ''}`;

    if (tokenCache.has(cacheKey)) {
      return { ok: true, token: tokenCache.get(cacheKey), cached: true };
    }

    const sessionId = `audit-replay-${replayRunId}-${normalizedRole}${normalizedModule ? `-${normalizedModule}` : ''}`;
    const regPayload = {
      sessionId,
      role: normalizedRole,
      ...(effectiveRegisterCwd ? { cwd: effectiveRegisterCwd } : {}),
      ...(normalizedModule ? { moduleId: normalizedModule } : {}),
    };

    const regUrl = `${daemonUrl}/api/agent/identity/register`;
    const regRes = await fetchJsonSafe(
      fetchImpl,
      regUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-eda-control-secret': controlSecret,
        },
        body: JSON.stringify(regPayload),
      },
      timeoutMs,
    );

    if (!regRes.ok) {
      return { ok: false, error: `Identity registration network error: ${regRes.error}` };
    }
    const token =
      regRes.json?.identityToken ?? regRes.json?.identity_token ?? regRes.json?.token ?? null;
    if (!regRes.httpOk || regRes.json?.ok === false || typeof token !== 'string' || !token) {
      return {
        ok: false,
        error: `Identity registration failed (HTTP ${regRes.status}): ${regRes.json?.error ?? regRes.rawText ?? 'no token returned'}`,
      };
    }

    tokenCache.set(cacheKey, token);
    tokensRegistered.push({
      role: normalizedRole,
      module_id: normalizedModule,
      session_id: sessionId,
    });
    return { ok: true, token, cached: false };
  }

  const stepResults = [];
  let executed = 0;
  let matched = 0;
  let drifted = 0;
  let failed = 0;
  let skipped = 0;
  let stoppedEarly = false;
  let stoppedAtStep = null;

  for (let i = 0; i < selectedPlanSteps.length; i++) {
    const { step, stepNum } = selectedPlanSteps[i];
    const method = (step.method || 'POST').toUpperCase();
    const isLastSelected = i === selectedPlanSteps.length - 1;

    if (!step.replayable) {
      skipped += 1;
      const rec = {
        step: stepNum,
        kind: step.kind ?? 'unknown',
        category: step.category ?? null,
        role: step.role ?? null,
        module_id: step.module_id ?? null,
        method,
        endpoint: step.endpoint ?? '',
        replayable: false,
        outcome: 'SKIPPED',
        skip_reason: step.skip_reason ?? 'not_replayable',
        expected_ok: step.expected_ok ?? null,
        expected_verdict: step.expected_verdict ?? null,
      };
      stepResults.push(rec);
      appendEventJsonl(eventsOut, { ts: new Date().toISOString(), mode: 'live', ...rec });
      continue;
    }

    const tokenRes = await getIdentityToken(step.role, step.module_id);
    if (!tokenRes.ok) {
      executed += 1;
      failed += 1;
      const rec = {
        step: stepNum,
        kind: step.kind ?? 'unknown',
        category: step.category ?? null,
        role: step.role ?? null,
        module_id: step.module_id ?? null,
        method,
        endpoint: step.endpoint ?? '',
        replayable: true,
        outcome: 'FAILED',
        error: tokenRes.error,
        expected_ok: step.expected_ok ?? null,
        expected_verdict: step.expected_verdict ?? null,
      };
      stepResults.push(rec);
      appendEventJsonl(eventsOut, { ts: new Date().toISOString(), mode: 'live', ...rec });
      if (stopOnDrift) {
        stoppedEarly = true;
        stoppedAtStep = stepNum;
        break;
      }
      if (!isLastSelected && delayMs + errorHoldMs > 0) {
        await sleepImpl(delayMs + errorHoldMs);
      }
      continue;
    }

    const requestUrl = buildStepUrl(daemonUrl, step.endpoint ?? '/', step.query, targetCwd);
    const hasBody = step.body !== undefined && step.body !== null && method !== 'GET' && method !== 'HEAD';
    const rawRewrittenBody = hasBody ? rewriteCwdDeep(step.body, targetCwd) : undefined;
    let rewrittenBody = rawRewrittenBody;
    if (
      hasBody &&
      normalizeAnonNets &&
      String(step.endpoint ?? '') === '/api/eda/pcb/tools/run' &&
      Array.isArray(rawRewrittenBody?.params?.nets) &&
      rawRewrittenBody.params.nets.some((n) => /^\$\d*N\d+$/i.test(String(n)))
    ) {
      const liveNets =
        rawRewrittenBody?.tool_id === 'route.rust_3d'
          ? await fetchLivePcbNets(fetchImpl, daemonUrl, getIdentityToken, timeoutMs)
          : [];
      rewrittenBody = normalizeAnonNetsInBody(step, rawRewrittenBody, liveNets);
    }
    const headers = {
      'x-eda-identity-token': tokenRes.token,
    };
    if (hasBody) {
      headers['content-type'] = 'application/json';
    }

    const runCameraPhase = async (phase) => {
      if (!followCamera || !isCanvasMutatingStep(step)) return;
      const camTokRes = await getIdentityToken('pcb_floorplan', null);
      if (!camTokRes.ok) return;
      await fetchJsonSafe(
        fetchImpl,
        `${daemonUrl}/api/eda/pcb/tools/run`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-eda-identity-token': camTokRes.token,
          },
          body: JSON.stringify({
            mode: 'cli_script',
            read_only: true,
            script: buildFollowCameraScript(step, phase),
          }),
        },
        Math.min(timeoutMs, 15000),
      ).catch(() => {});
    };

    // Switch tab BEFORE drawing starts so viewers watch primitives appear live on the right page
    await runCameraPhase('pre');

    const t0 = Date.now();
    const res = await fetchJsonSafe(
      fetchImpl,
      requestUrl,
      {
        method,
        headers,
        ...(hasBody ? { body: JSON.stringify(rewrittenBody) } : {}),
      },
      timeoutMs,
    );
    const durationMs = Date.now() - t0;
    executed += 1;

    if (!res.ok) {
      failed += 1;
      const rec = {
        step: stepNum,
        kind: step.kind ?? 'unknown',
        category: step.category ?? null,
        role: step.role ?? null,
        module_id: step.module_id ?? null,
        method,
        endpoint: step.endpoint ?? '',
        url: requestUrl,
        replayable: true,
        duration_ms: durationMs,
        outcome: 'FAILED',
        error: res.error,
        expected_ok: step.expected_ok ?? null,
        expected_verdict: step.expected_verdict ?? null,
      };
      stepResults.push(rec);
      appendEventJsonl(eventsOut, { ts: new Date().toISOString(), mode: 'live', ...rec });
      if (stopOnDrift) {
        stoppedEarly = true;
        stoppedAtStep = stepNum;
        break;
      }
      if (!isLastSelected && delayMs + errorHoldMs > 0) {
        await sleepImpl(delayMs + errorHoldMs);
      }
      continue;
    }

    const observedStatus = res.status;
    const observedOk =
      typeof res.json?.ok === 'boolean' ? res.json.ok : res.httpOk;
    const observedVerdict = extractObservedVerdict(res.json);
    const expectedOk = typeof step.expected_ok === 'boolean' ? step.expected_ok : null;
    const expectedVerdict =
      step.expected_verdict !== undefined && step.expected_verdict !== null
        ? normalizeVerdictValue(step.expected_verdict)
        : null;

    let outcome = 'MATCH';
    const driftReasons = [];

    if (expectedOk === true && observedStatus >= 500 && observedVerdict === null) {
      outcome = 'FAILED';
      driftReasons.push(`HTTP ${observedStatus} server error`);
    } else {
      if (expectedOk !== null && observedOk !== expectedOk) {
        driftReasons.push(`ok expected=${expectedOk} observed=${observedOk}`);
      }
      if (expectedVerdict !== null && observedVerdict !== expectedVerdict) {
        driftReasons.push(
          `verdict expected=${expectedVerdict} observed=${observedVerdict ?? 'null'}`,
        );
      }
      if (driftReasons.length > 0) {
        outcome = 'DRIFT';
      }
    }

    if (outcome === 'MATCH') matched += 1;
    else if (outcome === 'DRIFT') drifted += 1;
    else failed += 1;

    const rec = {
      step: stepNum,
      kind: step.kind ?? 'unknown',
      category: step.category ?? null,
      role: step.role ?? null,
      module_id: step.module_id ?? null,
      method,
      endpoint: step.endpoint ?? '',
      url: requestUrl,
      replayable: true,
      duration_ms: durationMs,
      outcome,
      expected_status: step.expected_status ?? null,
      observed_status: observedStatus,
      expected_ok: expectedOk,
      observed_ok: observedOk,
      expected_verdict: expectedVerdict,
      observed_verdict: observedVerdict,
      ...(driftReasons.length > 0 ? { drift_reasons: driftReasons } : {}),
    };
    stepResults.push(rec);
    appendEventJsonl(eventsOut, { ts: new Date().toISOString(), mode: 'live', ...rec });
    if (onStep) onStep(rec, i + 1, selectedPlanSteps.length);

    // Zoom to fit AFTER drawing completes so newly placed primitives stay centered
    await runCameraPhase('post');

    if (stopOnDrift && (outcome === 'DRIFT' || outcome === 'FAILED')) {
      stoppedEarly = true;
      stoppedAtStep = stepNum;
      break;
    }

    const isErrorBeat = expectedOk === false || outcome === 'DRIFT' || outcome === 'FAILED';
    const waitMs = delayMs + (isErrorBeat ? errorHoldMs : 0);
    if (!isLastSelected && waitMs > 0) {
      await sleepImpl(waitMs);
    }
  }

  const notRun = selectedPlanSteps.length - stepResults.length;
  const allMatched = drifted === 0 && failed === 0;

  return writeReportIfNeeded({
    ok: allMatched,
    aborted: false,
    exit_code: allMatched ? 0 : 2,
    mode: 'live',
    bundle_id: verification.bundle_id,
    plan_schema: plan.schema ?? null,
    daemon: daemonUrl,
    target_cwd: targetCwd ?? null,
    tokens_registered: tokensRegistered,
    stopped_early: stoppedEarly,
    stopped_at_step: stoppedAtStep,
    verification,
    warnings,
    summary: {
      total: selectedPlanSteps.length,
      executed,
      matched,
      drifted,
      failed,
      skipped,
      not_run: notRun,
    },
    steps: stepResults,
  });
}

// ---------------------------------------------------------------------------
// Human-Readable Formatters
// ---------------------------------------------------------------------------

function formatRate(rate) {
  if (!Number.isFinite(rate)) return 'n/a';
  const pct = Math.abs(rate) <= 1 ? rate * 100 : rate;
  return `${pct.toFixed(1)}%`;
}

function formatRateDelta(baseline, candidate) {
  const isRatio = Math.abs(baseline) <= 1 && Math.abs(candidate) <= 1;
  const diff = (candidate - baseline) * (isRatio ? 100 : 1);
  const sign = diff > 0 ? '+' : '';
  return `${sign}${diff.toFixed(1)}pp`;
}

function formatSignedNum(n, digits = 0) {
  const sign = n > 0 ? '+' : '';
  return `${sign}${digits > 0 ? n.toFixed(digits) : Math.round(n)}`;
}

function formatPctChange(pct) {
  if (pct === null || pct === undefined) return 'n/a';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(0).padStart(2, '0');
  return `${m}m${s}s`;
}

function formatVerifyHuman(res) {
  const lines = [];
  lines.push(`Audit Bundle Verification: ${res.valid ? 'VALID' : 'INVALID'}`);
  if (res.bundle_path) lines.push(`  Bundle : ${res.bundle_path}`);
  if (res.bundle_id) lines.push(`  ID     : ${res.bundle_id} (${res.schema ?? 'unknown'})`);
  if (res.exported_at) lines.push(`  Export : ${res.exported_at}`);
  lines.push(
    `  Files  : ${res.files_checked}/${res.manifest_files_count} manifested verified, ${res.sha256sums_count} SHA256SUMS entries`,
  );
  if (res.ledger.present) {
    lines.push(
      `  Ledger : ${res.ledger.valid ? 'VALID' : 'INVALID'} (${res.ledger.entry_count} entries, tail=${res.ledger.tail_hash ?? 'null'})`,
    );
  } else {
    lines.push('  Ledger : not present');
  }
  if (res.unmanifested_files.length > 0) {
    lines.push(`  Extra  : ${res.unmanifested_files.join(', ')}`);
  }
  if (res.errors.length > 0) {
    lines.push('  Errors :');
    for (const err of res.errors) lines.push(`    - ${err}`);
  }
  if (res.warnings.length > 0) {
    lines.push('  Warnings:');
    for (const w of res.warnings) lines.push(`    - ${w}`);
  }
  return lines.join('\n');
}

function formatSessionTreeLines(nodes, prefix = '') {
  const lines = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const isLast = i === nodes.length - 1;
    const branch = isLast ? '`- ' : '|- ';
    const childPrefix = prefix + (isLast ? '   ' : '|  ');
    const extras = [];
    if (node.model) extras.push(`model=${node.model}`);
    if (node.module_id) extras.push(`module=${node.module_id}`);
    if (node.stats?.totalTokens !== undefined) extras.push(`tokens=${node.stats.totalTokens}`);
    if (node.stats?.assistantTurns !== undefined) extras.push(`turns=${node.stats.assistantTurns}`);
    lines.push(
      `${prefix}${branch}[${node.role}] ${node.id}${extras.length ? ` (${extras.join(', ')})` : ''}`,
    );
    if (Array.isArray(node.children) && node.children.length > 0) {
      lines.push(...formatSessionTreeLines(node.children, childPrefix));
    }
  }
  return lines;
}

function formatInspectHuman(info) {
  const lines = [];
  lines.push(`=== Audit Bundle Inspect: ${info.bundle.bundle_id ?? '(unknown)'} ===`);
  lines.push(`Integrity : ${info.bundle.valid ? 'VALID' : 'INVALID'}`);
  lines.push(`Exported  : ${info.bundle.exported_at ?? 'n/a'} | Scope: ${info.bundle.scope ?? 'n/a'}`);
  lines.push(
    `Project   : ${info.project.name ?? 'n/a'} (key=${info.project.key ?? 'n/a'}, domain=${info.project.domain ?? 'n/a'})`,
  );
  if (info.project.cwd) lines.push(`CWD       : ${info.project.cwd}`);

  // Environment & Prompts
  const envEntries = Object.entries(info.environment).filter(
    ([k]) => k !== 'prompt_hashes' && k !== 'promptHashes',
  );
  if (envEntries.length > 0) {
    lines.push('\nEnvironment:');
    for (const [k, v] of envEntries) {
      lines.push(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
    }
  }
  const promptEntries = Object.entries(info.prompt_hashes);
  if (promptEntries.length > 0) {
    lines.push('\nPrompt Hashes:');
    for (const [k, v] of promptEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      lines.push(`  ${k}: ${v.slice(0, 16)}...`);
    }
  }
  if (info.roles_used.length > 0 || info.models_used.length > 0) {
    lines.push(
      `\nRoles     : ${info.roles_used.join(', ') || 'none'}\nModels    : ${info.models_used.join(', ') || 'none'}`,
    );
  }

  // KPIs
  const k = info.kpis;
  lines.push('\nKPI Summary:');
  lines.push(`  Assistant Turns   : ${k.assistantTurns} (aborted=${k.abortedTurns}, error=${k.errorTurns})`);
  lines.push(`  Total Tokens      : ${k.totalTokens.toLocaleString('en-US')} (cache hit ${formatRate(k.cacheHitRate)})`);
  lines.push(`  Cost Total        : $${k.costTotal.toFixed(4)}`);
  lines.push(`  Duration          : ${formatDuration(k.durationMs)}`);
  lines.push(
    `  Tool Calls        : ${k.toolCalls} (success ${formatRate(k.toolSuccessRate)}, hardErr=${k.toolHardErrors}, softErr=${k.toolSoftErrors})`,
  );
  lines.push(`  32k CoT Breakers  : ${k.circuitBreakerCount} (compactions=${k.compactionCount})`);

  // Session tree
  lines.push(`\nSession Tree (${info.sessions.count} sessions):`);
  if (info.sessions.tree.length > 0) {
    lines.push(...formatSessionTreeLines(info.sessions.tree, '  '));
  } else {
    lines.push('  (no session tree recorded)');
  }

  // Top failing tools
  lines.push(`\nTop Failing Tools (from ${info.timeline.event_count} timeline events):`);
  if (info.timeline.top_failing_tools.length > 0) {
    for (const t of info.timeline.top_failing_tools) {
      lines.push(
        `  - ${t.tool}: ${t.total_errors} errors (hard=${t.hard_errors}, soft=${t.soft_errors})`,
      );
    }
  } else {
    lines.push('  (none)');
  }

  // Verdicts
  lines.push('\nVerification Verdicts:');
  const verdictKeys = Object.keys(info.verdicts);
  if (verdictKeys.length > 0) {
    for (const gate of verdictKeys) {
      lines.push(`  ${gate.padEnd(14)}: ${info.verdicts[gate].status ?? 'N/A'}`);
    }
  } else {
    lines.push('  (none)');
  }

  // Replay plan
  const rp = info.replay_plan;
  lines.push('\nReplay Plan Summary:');
  if (rp.present) {
    lines.push(
      `  Steps: ${rp.total_steps} total (mutate=${rp.mutate_count}, verify_gate=${rp.verify_gate_count}, replayable=${rp.replayable_count}, skipped=${rp.non_replayable_count})`,
    );
  } else {
    lines.push('  (not present)');
  }

  return lines.join('\n');
}

function formatDiffHuman(diff) {
  const lines = [];
  lines.push('=== Audit Bundle Diff ===');
  lines.push(`Baseline  : ${diff.baseline.bundle_id ?? diff.baseline.path ?? 'baseline'}`);
  lines.push(`Candidate : ${diff.candidate.bundle_id ?? diff.candidate.path ?? 'candidate'}`);

  const k = diff.kpis;
  lines.push('\nKPI Comparison:');
  lines.push(
    `  Tokens          : ${k.totalTokens.baseline} -> ${k.totalTokens.candidate} (${formatSignedNum(k.totalTokens.delta)}, ${formatPctChange(k.totalTokens.pct_change)})`,
  );
  lines.push(
    `  Cache Hit Rate  : ${formatRate(k.cacheHitRate.baseline)} -> ${formatRate(k.cacheHitRate.candidate)} (${formatRateDelta(k.cacheHitRate.baseline, k.cacheHitRate.candidate)})`,
  );
  lines.push(
    `  Cost            : $${k.costTotal.baseline.toFixed(4)} -> $${k.costTotal.candidate.toFixed(4)} (${formatSignedNum(k.costTotal.delta, 4)}, ${formatPctChange(k.costTotal.pct_change)})`,
  );
  lines.push(
    `  Duration        : ${formatDuration(k.durationMs.baseline)} -> ${formatDuration(k.durationMs.candidate)} (${formatSignedNum(k.durationMs.delta)}ms, ${formatPctChange(k.durationMs.pct_change)})`,
  );
  lines.push(
    `  Turns           : ${k.assistantTurns.baseline} -> ${k.assistantTurns.candidate} (${formatSignedNum(k.assistantTurns.delta)})`,
  );
  lines.push(
    `  Tool Calls      : ${k.toolCalls.baseline} -> ${k.toolCalls.candidate} (${formatSignedNum(k.toolCalls.delta)})`,
  );
  lines.push(
    `  Tool Errors     : ${k.toolTotalErrors.baseline} -> ${k.toolTotalErrors.candidate} (${formatSignedNum(k.toolTotalErrors.delta)}; hard ${k.toolHardErrors.baseline}->${k.toolHardErrors.candidate}, soft ${k.toolSoftErrors.baseline}->${k.toolSoftErrors.candidate})`,
  );
  lines.push(
    `  Tool Success    : ${formatRate(k.toolSuccessRate.baseline)} -> ${formatRate(k.toolSuccessRate.candidate)} (${formatRateDelta(k.toolSuccessRate.baseline, k.toolSuccessRate.candidate)})`,
  );
  lines.push(
    `  32k CoT Breakers: ${k.circuitBreakerCount.baseline} -> ${k.circuitBreakerCount.candidate} (${formatSignedNum(k.circuitBreakerCount.delta)})`,
  );

  lines.push('\nPrompt Hash Diffs:');
  const changedPrompts = diff.prompt_hashes.entries.filter((e) => e.status !== 'UNCHANGED');
  if (changedPrompts.length === 0) {
    lines.push('  (no prompt hash changes)');
  } else {
    for (const p of changedPrompts) {
      lines.push(
        `  [${p.status}] ${p.path}: ${p.baseline_hash ? p.baseline_hash.slice(0, 12) : 'none'} -> ${p.candidate_hash ? p.candidate_hash.slice(0, 12) : 'none'}`,
      );
    }
  }

  lines.push('\nRoles & Models:');
  const r = diff.roles_and_models.roles;
  const m = diff.roles_and_models.models;
  lines.push(
    `  Roles : +[${r.added.join(', ')}] -[${r.removed.join(', ')}]`,
  );
  lines.push(
    `  Models: +[${m.added.join(', ')}] -[${m.removed.join(', ')}]`,
  );

  lines.push('\nVerification Verdicts:');
  for (const v of diff.verdicts.entries) {
    lines.push(
      `  ${v.gate.padEnd(12)}: ${(v.baseline ?? 'N/A').padEnd(8)} -> ${(v.candidate ?? 'N/A').padEnd(8)} [${v.status}]`,
    );
  }
  const vs = diff.verdicts.summary;
  lines.push(
    `  Summary: improved=${vs.improved}, regressed=${vs.regressed}, changed=${vs.changed}, unchanged=${vs.unchanged}`,
  );

  return lines.join('\n');
}

function formatReplayHuman(res) {
  const lines = [];
  if (res.aborted) {
    lines.push(`Replay ABORTED (${res.reason}): ${res.error}`);
    return lines.join('\n');
  }

  if (res.schema === CANVAS_REPLAY_SCHEMA && res.mode === 'live') {
    lines.push(`=== Canvas Replay v2 (${String(res.track || 'beauty').toUpperCase()} / ${res.execution_mode}) ===`);
    lines.push(`Bundle    : ${res.bundle_id ?? '(unknown)'}`);
    if (res.daemon) lines.push(`Daemon    : ${res.daemon}`);
    if (res.target_cwd) lines.push(`Target    : ${res.target_cwd}`);
    if (res.preflight) {
      lines.push(
        `Preflight : pages=${res.preflight.pages ?? 0}, modules_primed=${res.preflight.modules_primed ?? 0}, sandbox_applied=${res.preflight.sandbox_applied ?? 0}`,
      );
    }
    lines.push('');
    for (const r of res.results ?? []) {
      lines.push(
        `  #${String(r.shot).padStart(3, '0')} [${r.ok ? 'OK  ' : 'FAIL'}] ${r.label} (${r.duration_ms ?? 0}ms)${r.error ? ` :: ${r.error}` : ''}`,
      );
    }
    lines.push('');
    lines.push(
      `v2 Summary: total=${res.summary.total}, matched=${res.summary.matched}, failed=${res.summary.failed}`,
    );
    return lines.join('\n');
  }

  lines.push(`=== Audit Bundle Replay (${res.mode.toUpperCase()}) ===`);
  lines.push(`Bundle : ${res.bundle_id ?? '(unknown)'}`);
  if (res.schema) lines.push(`Schema : ${res.schema} (track=${res.track}, mode=${res.execution_mode})`);
  if (res.daemon) lines.push(`Daemon : ${res.daemon}`);
  if (res.target_cwd) lines.push(`Target : ${res.target_cwd}`);
  if (res.health) {
    lines.push(
      `Health : ${res.health.reachable ? `OK (HTTP ${res.health.status})` : `UNREACHABLE (${res.health.error})`}`,
    );
  }
  for (const w of res.warnings ?? []) {
    lines.push(`Warning: ${w}`);
  }

  lines.push('');
  for (const s of res.steps) {
    const kindTag = s.kind === 'mutate' ? '[MUTATE]' : s.kind === 'verify_gate' ? '[GATE]' : `[${String(s.kind).toUpperCase()}]`;
    const expectStr = `expect_ok=${s.expected_ok}${s.expected_verdict ? ` verdict=${s.expected_verdict}` : ''}`;
    if (res.mode === 'dry-run') {
      const replayTag = s.replayable ? 'replayable' : `skip(${s.skip_reason ?? 'no'})`;
      lines.push(
        `  #${String(s.step).padStart(3, '0')} ${kindTag.padEnd(8)} ${(s.role ?? '-').padEnd(14)} ${s.method.padEnd(6)} ${s.endpoint} | ${replayTag} | ${expectStr}`,
      );
    } else {
      const obsStr =
        s.outcome === 'SKIPPED'
          ? `skip(${s.skip_reason ?? 'no'})`
          : s.error
            ? `error=${s.error}`
            : `http=${s.observed_status} ok=${s.observed_ok}${s.observed_verdict ? ` verdict=${s.observed_verdict}` : ''}`;
      const driftStr = s.drift_reasons?.length ? ` :: ${s.drift_reasons.join('; ')}` : '';
      lines.push(
        `  #${String(s.step).padStart(3, '0')} [${s.outcome.padEnd(7)}] ${kindTag.padEnd(8)} ${(s.role ?? '-').padEnd(14)} ${s.method.padEnd(6)} ${s.endpoint} | ${obsStr}${driftStr}`,
      );
    }
  }

  lines.push('');
  if (res.mode === 'dry-run') {
    lines.push(
      `Dry-Run Summary: total=${res.summary.total}, mutate=${res.summary.mutate_count}, verify_gate=${res.summary.verify_gate_count}, replayable=${res.summary.replayable}, skipped=${res.summary.skipped}`,
    );
  } else {
    lines.push(
      `Live Replay Summary: total=${res.summary.total}, executed=${res.summary.executed}, MATCH=${res.summary.matched}, DRIFT=${res.summary.drifted}, FAILED=${res.summary.failed}, SKIPPED=${res.summary.skipped}${res.stopped_early ? ` (stopped early at step #${res.stopped_at_step}, not_run=${res.summary.not_run})` : ''}`,
    );
  }
  return lines.join('\n');
}

function formatVideoScriptHuman(res) {
  if (!res.ok) return `Error: ${res.error}`;
  const lines = [
    `Video Script Exported: ${res.bundle_id ?? '(unknown)'} (${res.schema})`,
    `  Integrity  : ${res.bundle_valid ? 'VALID' : 'UNVERIFIED'}`,
    `  Chapters   : ${res.summary.chapters} acts`,
    `  Highlights : ${res.summary.highlights} total (${res.summary.dramatic_highlights} dramatic error/breaker/recovery beats)`,
    `  Replay     : ${res.summary.replay_steps} steps (~${formatDuration(res.summary.estimated_live_duration_ms)} live, ~${formatDuration(res.summary.estimated_reel_duration_ms)} reel)`,
    `  Media      : ${res.media_extracted}/${res.summary.referenced_media} frame(s) extracted`,
  ];
  if (res.out_dir) {
    lines.push(`  Output Dir : ${res.out_dir}`);
    lines.push(`  Files      : ${res.files.join(', ')}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Entry Point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        flags[key] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const valueFlags = new Set([
          'daemon',
          'target-cwd',
          'control-secret',
          'report',
          'out',
          'track',
          'delay-ms',
          'error-hold-ms',
          'timeout-ms',
          'from-step',
          'to-step',
          'skip-endpoints',
          'events-out',
        ]);
        if (valueFlags.has(key)) {
          if (i + 1 >= argv.length) {
            throw new Error(`Flag --${key} requires a value`);
          }
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0] ?? null, args: positionals.slice(1), flags };
}

const USAGE_TEXT = `Usage: bun scripts/audit-bundle.mjs <command> [options]

Commands:
  verify       <bundle.zip> [--json]
  inspect      <bundle.zip> [--json]
  diff         <baseline.zip> <candidate.zip> [--json]
  replay       <bundle.zip> [--dry-run] [--live] [--track beauty|director] [--force-tool-compat]
                            [--daemon <url>] [--target-cwd <dir>]
                            [--control-secret <secret>] [--stop-on-drift] [--allow-unverified]
                            [--only-mutate] [--canvas-only] [--follow-camera] [--normalize-anon-nets]
                            [--from-step <n>] [--to-step <n>]
                            [--skip-endpoints <csv>] [--delay-ms <ms>] [--error-hold-ms <ms>]
                            [--timeout-ms <ms>] [--events-out <jsonl>] [--report <path>] [--json]
  compile-replay <bundle.zip> [--out <path>] [--recompile] [--allow-unverified] [--json]
  video-script <bundle.zip> [--out <dir>] [--delay-ms <ms>] [--error-hold-ms <ms>]
                            [--timeout-ms <ms>] [--canvas-only] [--include-verify]
                            [--skip-endpoints <csv>] [--skip-media] [--allow-unverified] [--json]
`;

export async function runCli(argv = process.argv.slice(2), io = { stdout: console.log, stderr: console.error }) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    io.stderr(USAGE_TEXT);
    return 1;
  }

  const { command, args, flags } = parsed;
  const asJson = Boolean(flags.json);

  if (!command || command === 'help' || flags.help) {
    io.stdout(USAGE_TEXT);
    return 0;
  }

  try {
    if (command === 'verify') {
      if (args.length < 1) {
        io.stderr('Error: verify requires <bundle.zip>');
        return 1;
      }
      const res = verifyBundle(args[0]);
      io.stdout(asJson ? JSON.stringify(res, null, 2) : formatVerifyHuman(res));
      return res.valid ? 0 : 1;
    }

    if (command === 'inspect') {
      if (args.length < 1) {
        io.stderr('Error: inspect requires <bundle.zip>');
        return 1;
      }
      const info = inspectBundle(args[0]);
      io.stdout(asJson ? JSON.stringify(info, null, 2) : formatInspectHuman(info));
      return 0;
    }

    if (command === 'diff') {
      if (args.length < 2) {
        io.stderr('Error: diff requires <baseline.zip> <candidate.zip>');
        return 1;
      }
      const diff = diffBundles(args[0], args[1]);
      io.stdout(asJson ? JSON.stringify(diff, null, 2) : formatDiffHuman(diff));
      return 0;
    }

    if (command === 'compile-replay') {
      if (args.length < 1) {
        io.stderr('Error: compile-replay requires <bundle.zip>');
        return 1;
      }
      const res = compileReplayBundle(args[0], {
        outPath: typeof flags.out === 'string' ? flags.out : undefined,
        recompile: Boolean(flags.recompile),
        allowUnverified: Boolean(flags['allow-unverified']),
      });
      if (!res.ok) {
        io.stdout(asJson ? JSON.stringify(res, null, 2) : `Error: ${res.error}`);
        return res.exit_code;
      }
      const r = res.replay;
      if (asJson) {
        io.stdout(JSON.stringify(res, null, 2));
      } else {
        const beautyCount = Array.isArray(r.tracks?.beauty) ? r.tracks.beauty.length : 0;
        const compatCount = Array.isArray(r.tracks?.beauty_tool_compat) ? r.tracks.beauty_tool_compat.length : 0;
        const dramaCount = Array.isArray(r.tracks?.director?.drama) ? r.tracks.director.drama.length : 0;
        io.stdout(
          [
            `Compiled Canvas Replay v2 (${res.source}): ${r.bundle_id ?? '(unknown)'}`,
            `  Execution Mode : ${r.version_contract?.execution_mode}`,
            `  Preflight      : pages=${r.preflight?.pages?.length ?? 0}, modules=${r.preflight?.modules?.length ?? 0}, sandbox_overrides=${r.preflight?.sandbox_overrides?.length ?? 0}, pcb_constraints=${Boolean(r.preflight?.pcb_constraints_yaml)}`,
            `  Tracks         : beauty=${beautyCount} (tool_compat=${compatCount}), director_drama=${dramaCount}`,
            ...(res.out_path ? [`  Output         : ${res.out_path}`] : []),
          ].join('\n'),
        );
      }
      return 0;
    }

    if (command === 'replay') {
      if (args.length < 1) {
        io.stderr('Error: replay requires <bundle.zip>');
        return 1;
      }
      if (flags['dry-run'] && flags.live) {
        io.stderr('Error: --dry-run and --live cannot be used together');
        return 1;
      }
      const trackArg = typeof flags.track === 'string' ? flags.track : undefined;
      if (trackArg && trackArg !== 'beauty' && trackArg !== 'director') {
        io.stderr('Error: --track must be "beauty" or "director"');
        return 1;
      }
      const liveProgress =
        Boolean(flags.live) &&
        !asJson &&
        Boolean(flags['events-out'] || flags['canvas-only'] || flags['delay-ms'] || trackArg);
      const res = await replayBundle(args[0], {
        live: Boolean(flags.live),
        track: trackArg,
        forceToolCompat: Boolean(flags['force-tool-compat']),
        daemon: typeof flags.daemon === 'string' ? flags.daemon : undefined,
        targetCwd: typeof flags['target-cwd'] === 'string' ? flags['target-cwd'] : undefined,
        controlSecret: typeof flags['control-secret'] === 'string' ? flags['control-secret'] : undefined,
        stopOnDrift: Boolean(flags['stop-on-drift']),
        allowUnverified: Boolean(flags['allow-unverified']),
        reportPath: typeof flags.report === 'string' ? flags.report : undefined,
        onlyMutate: Boolean(flags['only-mutate']),
        canvasOnly: Boolean(flags['canvas-only']),
        followCamera: flags['no-follow-camera']
          ? false
          : flags['follow-camera']
            ? true
            : undefined,
        normalizeAnonNets: Boolean(flags['normalize-anon-nets']),
        fromStep: typeof flags['from-step'] === 'string' ? Number(flags['from-step']) : undefined,
        toStep: typeof flags['to-step'] === 'string' ? Number(flags['to-step']) : undefined,
        skipEndpoints: typeof flags['skip-endpoints'] === 'string' ? flags['skip-endpoints'] : undefined,
        delayMs: typeof flags['delay-ms'] === 'string' ? Number(flags['delay-ms']) : undefined,
        errorHoldMs: typeof flags['error-hold-ms'] === 'string' ? Number(flags['error-hold-ms']) : undefined,
        timeoutMs: typeof flags['timeout-ms'] === 'string' ? Number(flags['timeout-ms']) : undefined,
        eventsOut: typeof flags['events-out'] === 'string' ? flags['events-out'] : undefined,
        ...(liveProgress
          ? {
              onStep: (rec, idx, total) => {
                if (rec.label) {
                  io.stderr(
                    `  [${idx}/${total}] #${rec.shot} ${rec.ok ? 'OK' : 'FAIL'} ${rec.label} (${rec.duration_ms ?? 0}ms)`,
                  );
                } else {
                  io.stderr(
                    `  [${idx}/${total}] #${rec.step} ${rec.outcome} ${rec.endpoint} (${rec.duration_ms ?? 0}ms)`,
                  );
                }
              },
            }
          : {}),
      });
      io.stdout(asJson ? JSON.stringify(res, null, 2) : formatReplayHuman(res));
      return res.exit_code;
    }

    if (command === 'video-script') {
      if (args.length < 1) {
        io.stderr('Error: video-script requires <bundle.zip>');
        return 1;
      }
      const res = await exportVideoScript(args[0], {
        outDir: typeof flags.out === 'string' ? flags.out : undefined,
        delayMs: typeof flags['delay-ms'] === 'string' ? Number(flags['delay-ms']) : undefined,
        errorHoldMs: typeof flags['error-hold-ms'] === 'string' ? Number(flags['error-hold-ms']) : undefined,
        timeoutMs: typeof flags['timeout-ms'] === 'string' ? Number(flags['timeout-ms']) : undefined,
        canvasOnly: Boolean(flags['canvas-only']),
        includeVerify: Boolean(flags['include-verify']),
        skipEndpoints:
          typeof flags['skip-endpoints'] === 'string'
            ? flags['skip-endpoints'].split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
        skipMedia: Boolean(flags['skip-media']),
        allowUnverified: Boolean(flags['allow-unverified']),
      });
      io.stdout(asJson ? JSON.stringify(res, null, 2) : formatVideoScriptHuman(res));
      return res.exit_code;
    }

    io.stderr(`Error: unknown command "${command}"\n`);
    io.stderr(USAGE_TEXT);
    return 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) {
      io.stdout(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      io.stderr(`Error: ${msg}`);
    }
    return 1;
  }
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const argPath = path.resolve(process.argv[1]);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath;
  }
}

if (isDirectCliInvocation()) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
