import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('tsx'))('esbuild');
export async function bundle(entry, globalName = 'piLayout') {
  const result = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, platform: 'browser', format: 'iife',
    write: false, globalName, target: 'es2020', legalComments: 'none' });
  return result.outputFiles[0].text;
}
