import { mkdir, writeFile } from 'node:fs/promises';
import { bundle } from './pcb-bundle.mjs';

const out = new URL('../dist/pcb/', import.meta.url);
await mkdir(out, { recursive: true });
for (const [entry, method] of [['pcbCapture', 'capture'], ['pcbApply', 'apply'], ['pcbApplyCombined', 'applyCombined'], ['pcbApplyOutline', 'applyOutline'], ['pcbApplyPatch', 'applyPatch'], ['pcbApplyNativeOps', 'applyNativeOps'], ['pcbCopperCapture','copper']]) {
  const script = await bundle(new URL(`../src/pcb/${entry}.ts`, import.meta.url));
  if (/solvePeripherals|undoLastCommandGroup|renderReview|\.save\(|openDocument|doSelectPrimitives/.test(script) ||
      (!method.startsWith('apply') && /beginCommandGroup|\.modify\(|\.create\(|\.delete\(/.test(script))) throw Error(`Unexpected code in ${entry}`);
  // Electron's runtime filter only ships JS. Keep the top-level return in
  // the CLI invocation, so these assets are themselves valid scripts.
  await writeFile(new URL(`${method}.iife.js`, out), script);
}
