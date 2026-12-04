import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import JSZip from 'jszip';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const outDir = path.join(rootDir, 'build', 'dist');

await fs.mkdir(distDir, { recursive: true });
await fs.mkdir(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src', 'index.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'edaEsbuildExportName',
  minify: false,
  target: 'es2020',
  outfile: path.join(distDir, 'index.js'),
});

const zip = new JSZip();
zip.file('extension.json', await fs.readFile(path.join(rootDir, 'extension.json')));
zip.file('dist/index.js', await fs.readFile(path.join(distDir, 'index.js')));
zip.file('iframe/index.html', await fs.readFile(path.join(rootDir, 'iframe', 'index.html')));
zip.file('locales/zh-Hans.json', await fs.readFile(path.join(rootDir, 'locales', 'zh-Hans.json')));
zip.file('locales/en.json', await fs.readFile(path.join(rootDir, 'locales', 'en.json')));

const eextBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
const eextPath = path.join(outDir, 'eda-pi-bridge.eext');
await fs.writeFile(eextPath, eextBuffer);

console.log(`[eext-shell] Built ${eextPath} (${eextBuffer.length} bytes)`);
