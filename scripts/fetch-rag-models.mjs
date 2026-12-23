/**
 * Fetch and stage the default offline RAG ONNX engines (Embedding + Reranker)
 * for release and desktop installer packaging.
 *
 * Models staged (all INT8/Q8 quantized, text-only — omits unused audio/vision encoders):
 *   1. Embedding: onnx-community/embeddinggemma-2-ONNX (dim=256, int8/q8, matches parts-vectors-seed.db)
 *   2. Reranker:  onnx-community/gte-multilingual-reranker-base (q8, AVX/VNNI CPU-optimal)
 *
 * Usage:
 *   node scripts/fetch-rag-models.mjs [destDir]
 *
 * Env:
 *   HF_ENDPOINT       Override HuggingFace host (e.g. https://hf-mirror.com)
 *   EDA_RAG_SEED_DIR  Optional local models-cache directory to copy from before downloading
 */
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const BUNDLED_RAG_MODELS = [
  {
    role: 'embedding',
    modelId: 'onnx-community/embeddinggemma-2-ONNX',
    dtype: 'q8',
    quantization: 'int8',
    dimensions: 256,
    files: [
      { path: 'config.json', minBytes: 100 },
      { path: 'tokenizer.json', minBytes: 1_000_000 },
      { path: 'tokenizer_config.json', minBytes: 100 },
      { path: 'onnx/model_quantized.onnx', minBytes: 100_000 },
      { path: 'onnx/model_quantized.onnx_data', minBytes: 100_000_000 },
    ],
  },
  {
    role: 'reranker',
    modelId: 'onnx-community/gte-multilingual-reranker-base',
    dtype: 'q8',
    quantization: 'int8',
    files: [
      { path: 'config.json', minBytes: 100 },
      { path: 'special_tokens_map.json', minBytes: 10 },
      { path: 'tokenizer.json', minBytes: 1_000_000 },
      { path: 'tokenizer_config.json', minBytes: 100 },
      { path: 'onnx/model_quantized.onnx', minBytes: 100_000_000 },
    ],
  },
];

const RETRIES = 3;

function candidateSeedDirs(rootDir) {
  const dirs = [];
  if (process.env.EDA_RAG_SEED_DIR?.trim()) {
    dirs.push(path.resolve(process.env.EDA_RAG_SEED_DIR.trim()));
  }
  dirs.push(path.join(rootDir, 'release', 'rag-models'));
  dirs.push(path.join(rootDir, 'release', 'agent', 'pi-home', 'models-cache'));
  if (process.platform === 'win32' && process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, 'JLC EDA-Pi Agents', 'pi-home', 'models-cache'));
  } else {
    dirs.push(path.join(os.homedir(), '.config', 'JLC EDA-Pi Agents', 'pi-home', 'models-cache'));
  }
  return dirs;
}

function candidateHosts() {
  const hosts = [];
  if (process.env.HF_ENDPOINT?.trim()) {
    hosts.push(process.env.HF_ENDPOINT.trim().replace(/\/+$/, ''));
  }
  for (const h of ['https://huggingface.co', 'https://hf-mirror.com']) {
    if (!hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  const stream = fsSync.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function fileSizeIfValid(filePath, minBytes) {
  try {
    const st = await fs.stat(filePath);
    if (st.isFile() && st.size >= minBytes) return st.size;
  } catch {
    // missing
  }
  return 0;
}

async function downloadFile(modelId, relPath, destPath, minBytes) {
  const hosts = candidateHosts();
  let lastError;
  for (const host of hosts) {
    const url = `${host}/${modelId}/resolve/main/${relPath}`;
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      const tmpPath = `${destPath}.tmp`;
      try {
        console.log(`[fetch-rag-models] Downloading ${modelId}/${relPath} from ${host}...`);
        const res = await fetch(url, { redirect: 'follow' });
        if (!res.ok) {
          const err = new Error(`HTTP ${res.status}`);
          err.retryable = res.status >= 500 || res.status === 429;
          throw err;
        }
        if (!res.body) throw new Error('Empty response body');
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await pipeline(Readable.fromWeb(res.body), fsSync.createWriteStream(tmpPath));
        const st = await fs.stat(tmpPath);
        if (st.size < minBytes) {
          throw new Error(`Downloaded size ${st.size} < expected minimum ${minBytes}`);
        }
        await fs.rename(tmpPath, destPath);
        console.log(
          `[fetch-rag-models] Saved ${modelId}/${relPath} (${(st.size / 1048576).toFixed(2)} MB)`,
        );
        return st.size;
      } catch (err) {
        lastError = err;
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        if (err?.retryable === false || attempt === RETRIES) break;
        const waitMs = attempt * 3000;
        console.warn(
          `[fetch-rag-models] Retry ${attempt}/${RETRIES - 1} for ${relPath} after ${err.message}...`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw new Error(
    `[fetch-rag-models] Failed to fetch ${modelId}/${relPath}: ${lastError?.message ?? 'unknown error'}`,
  );
}

/**
 * Ensure `destDir` contains both verified offline RAG models (Embedding + Reranker)
 * and return a summary object suitable for `release/manifest.json`.
 */
export async function fetchRagModels(destDir, opts = {}) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = opts.rootDir ?? path.resolve(__dirname, '..');
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true });

  const manifestPath = path.join(resolvedDest, 'manifest.json');
  let prevManifest = null;
  try {
    prevManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {
    prevManifest = null;
  }

  // Fast-path check: if manifest matches current spec and every file exists with matching byte size, skip hashing/downloading.
  if (prevManifest?.schema === 'eda-pi.rag-models.v1' && Array.isArray(prevManifest.models)) {
    let allValid = prevManifest.models.length === BUNDLED_RAG_MODELS.length;
    if (allValid) {
      for (const spec of BUNDLED_RAG_MODELS) {
        const entry = prevManifest.models.find(
          (m) => m.role === spec.role && m.modelId === spec.modelId && m.dtype === spec.dtype,
        );
        if (!entry || !Array.isArray(entry.files) || entry.files.length !== spec.files.length) {
          allValid = false;
          break;
        }
        for (const fSpec of spec.files) {
          const fEntry = entry.files.find((f) => f.path === fSpec.path);
          const dst = path.join(resolvedDest, ...spec.modelId.split('/'), ...fSpec.path.split('/'));
          const size = await fileSizeIfValid(dst, fSpec.minBytes);
          if (!fEntry || size !== fEntry.bytes) {
            allValid = false;
            break;
          }
        }
        if (!allValid) break;
      }
    }
    if (allValid) {
      console.log(
        `[fetch-rag-models] Verified cached RAG models at ${resolvedDest} (${prevManifest.models.length} engines, ${(prevManifest.totalBytes / 1048576).toFixed(2)} MB).`,
      );
      return prevManifest;
    }
  }

  const seedDirs = candidateSeedDirs(rootDir).filter((d) => path.resolve(d) !== resolvedDest);
  const modelsSummary = [];
  let totalBytes = 0;

  for (const spec of BUNDLED_RAG_MODELS) {
    const modelFiles = [];
    let modelBytes = 0;
    for (const fSpec of spec.files) {
      const dst = path.join(resolvedDest, ...spec.modelId.split('/'), ...fSpec.path.split('/'));
      let size = await fileSizeIfValid(dst, fSpec.minBytes);
      if (!size) {
        let copiedFromSeed = false;
        for (const seed of seedDirs) {
          const src = path.join(seed, ...spec.modelId.split('/'), ...fSpec.path.split('/'));
          const seedSize = await fileSizeIfValid(src, fSpec.minBytes);
          if (seedSize) {
            await fs.mkdir(path.dirname(dst), { recursive: true });
            const tmp = `${dst}.tmp`;
            await fs.copyFile(src, tmp);
            await fs.rename(tmp, dst);
            size = seedSize;
            copiedFromSeed = true;
            console.log(
              `[fetch-rag-models] Staged ${spec.modelId}/${fSpec.path} from local cache (${(size / 1048576).toFixed(2)} MB)`,
            );
            break;
          }
        }
        if (!copiedFromSeed) {
          size = await downloadFile(spec.modelId, fSpec.path, dst, fSpec.minBytes);
        }
      }
      const sha256 = await sha256File(dst);
      modelFiles.push({ path: fSpec.path, bytes: size, sha256 });
      modelBytes += size;
    }
    totalBytes += modelBytes;
    modelsSummary.push({
      role: spec.role,
      modelId: spec.modelId,
      dtype: spec.dtype,
      quantization: spec.quantization,
      ...(spec.dimensions ? { dimensions: spec.dimensions } : {}),
      bytes: modelBytes,
      files: modelFiles,
    });
  }

  const manifest = {
    schema: 'eda-pi.rag-models.v1',
    builtAt: new Date().toISOString(),
    totalBytes,
    models: modelsSummary,
  };
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(
    `[fetch-rag-models] Ready: ${modelsSummary.length} RAG engines staged at ${resolvedDest} (${(totalBytes / 1048576).toFixed(2)} MB total).`,
  );
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, '..');
  const dest = process.argv[2] ? path.resolve(process.argv[2]) : path.join(rootDir, 'release', 'rag-models');
  await fetchRagModels(dest, { rootDir });
}
