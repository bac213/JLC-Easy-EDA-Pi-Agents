/**
 * Zero-dependency pure TypeScript ZIP writer & reader (`node:zlib` Deflate + CRC-32).
 *
 * Produces standard PKZIP 2.0 archives with UTF-8 filename flag (bit 11) set so
 * Chinese filenames open cleanly in Windows Explorer, 7-Zip, macOS Archive Utility,
 * Python `zipfile`, and `unzip`.
 */
import zlib from "node:zlib";

export interface ZipInputEntry {
  /** POSIX-style relative path inside archive (e.g. `sessions/01-orchestrator.jsonl`). */
  path: string;
  /** File bytes or UTF-8 string content. */
  data: Uint8Array | Buffer | string;
  /** Optional modification timestamp (defaults to `Date.now()`). */
  mtime?: Date | number;
  /** Force STORE (method 0) instead of DEFLATE (method 8), e.g. for PNG/ZIP files. */
  store?: boolean;
}

export interface ZipParsedEntry {
  path: string;
  data: Buffer;
  crc32: number;
  compressionMethod: number;
  uncompressedSize: number;
  compressedSize: number;
}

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

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(input?: Date | number): { dosTime: number; dosDate: number } {
  const d =
    input instanceof Date
      ? input
      : typeof input === "number" && Number.isFinite(input)
        ? new Date(input)
        : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function sanitizeZipPath(raw: string): string {
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  if (!cleaned) {
    throw new Error(`Invalid ZIP entry path: ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

const ALREADY_COMPRESSED_RE = /\.(?:png|jpe?g|webp|gif|zip|gz|br|pdf|woff2|mp4)$/i;

/**
 * Build a deterministic, standard PKZIP archive buffer from in-memory entries.
 */
export function buildZip(entries: readonly ZipInputEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const relPath = sanitizeZipPath(entry.path);
    const nameBuf = Buffer.from(relPath, "utf8");
    const rawBuf =
      typeof entry.data === "string"
        ? Buffer.from(entry.data, "utf8")
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data);

    const crc = crc32(rawBuf);
    const preferStore = entry.store === true || rawBuf.length < 64 || ALREADY_COMPRESSED_RE.test(relPath);
    let method = 0;
    let payload = rawBuf;

    if (!preferStore) {
      const deflated = zlib.deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length + 12 < rawBuf.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    const flags = 0x0800; // UTF-8 filename encoding

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed: 2.0
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix / 2.0
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs (-rw-r--r--)
    cdh.writeUInt32LE(offset, 42); // relative offset of LFH

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Parse a standard PKZIP archive buffer (Store 0 / Deflate 8) and validate CRC-32.
 */
export function parseZip(buf: Buffer | Uint8Array): ZipParsedEntry[] {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let eocdOffset = -1;
  const minOffset = Math.max(0, data.length - 65557);
  for (let i = data.length - 22; i >= minOffset; i--) {
    if (data.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: EOCD signature not found");
  }

  const totalEntries = data.readUInt16LE(eocdOffset + 10);
  const cdOffset = data.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const out: ZipParsedEntry[] = [];

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > data.length || data.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory entry at index ${i}`);
    }
    const method = data.readUInt16LE(pos + 10);
    const expectedCrc = data.readUInt32LE(pos + 16);
    const compressedSize = data.readUInt32LE(pos + 20);
    const uncompressedSize = data.readUInt32LE(pos + 24);
    const nameLen = data.readUInt16LE(pos + 28);
    const extraLen = data.readUInt16LE(pos + 30);
    const commentLen = data.readUInt16LE(pos + 32);
    const lfhOffset = data.readUInt32LE(pos + 42);
    const rawName = data.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/")) continue;
    const cleanPath = sanitizeZipPath(rawName);

    if (lfhOffset + 30 > data.length || data.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${cleanPath}`);
    }
    const lfhNameLen = data.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = data.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const compSlice = data.subarray(dataStart, dataStart + compressedSize);

    let unpacked: Buffer;
    if (method === 0) {
      unpacked = Buffer.from(compSlice);
    } else if (method === 8) {
      unpacked = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${cleanPath}`);
    }

    if (unpacked.length !== uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for ${cleanPath}: expected ${uncompressedSize}, got ${unpacked.length}`,
      );
    }
    const actualCrc = crc32(unpacked);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP CRC32 mismatch for ${cleanPath}: expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}`,
      );
    }

    out.push({
      path: cleanPath,
      data: unpacked,
      crc32: actualCrc,
      compressionMethod: method,
      uncompressedSize,
      compressedSize,
    });
  }

  return out;
}
