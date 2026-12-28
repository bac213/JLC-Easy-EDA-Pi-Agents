import { fileURLToPath } from 'node:url';

export async function bundle(entry, globalName = 'piLayout') {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(entry)],
    target: 'browser',
    format: 'cjs',
  });
  if (!result.success) {
    const details = result.logs.map((l) => l.message || String(l)).join('\n');
    throw new Error(`Bun.build failed for ${entry}:\n${details}`);
  }
  const text = await result.outputs[0].text();
  return `var ${globalName} = (() => {\n"use strict";\nvar module = { exports: {} };\nvar exports = module.exports;\n${text}\nreturn module.exports;\n})();\n`;
}
