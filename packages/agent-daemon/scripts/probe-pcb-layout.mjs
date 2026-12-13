import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bundle } from './pcb-bundle.mjs';

import { tsImport } from 'tsx/esm/api';

// Only the capture runs in the editor. Simulated IDs, search and rendering
// never cross back into the editor, even via a CLI argument.
async function review(scene, refs) {
  const { comparePeripherals } = await tsImport('../src/pcb/peripheralPlan.ts', import.meta.url);
  const { renderReview } = await tsImport('../src/pcb/peripheralView.ts', import.meta.url);
  if (refs) {
    scene.selected = refs.map(ref => {
      const found = scene.parts.filter(p => p.ref === ref);
      if (found.length !== 1) throw Error('位号缺失或重复：' + ref);
      return found[0].id;
    }).sort();
  }
  const t = Date.now(), {best:plan,initial,score,trials,scope} = comparePeripherals(scene,[]);
  const ms = Date.now() - t;
  const pending = scope.links.filter(l=>!l.active).map(l=>({ref:l.ref,
    reason:`待定 · ${l.net} / ${l.other || '未连接'} · ${l.peers.join('、') || '需确认归属'}`}));
  const { html, count } = renderReview(scene, {...plan, skipped:[...pending,...plan.skipped]});
  return { html, count, ms, initial, score, trials, pending:pending.length, skipped:plan.skipped.length, components:scene.parts.length,
    pads:scene.parts.reduce((n,p) => n + p.pins.length, 0), obstacles:scene.obstacles.length };
}

function cli(args, input) {
  let raw;
  try { raw = execFileSync('lceda-pro', args, { input, encoding:'utf8', windowsHide:true, timeout:35000, maxBuffer:24e6 }); }
  catch (e) { raw = e.stdout || e.stderr; if (!raw) throw e; }
  const r = JSON.parse(raw.trim());
  if (!r.ok) throw new Error(r.error?.message ?? 'CLI 失败');
  return r.value;
}
async function run() {
  const { values } = parseArgs({ options: { session:{type:'string'}, simulate:{type:'string'}, help:{type:'boolean'} } });
  if (values.help) return console.log('pnpm probe:layout [--session ID] [--simulate U1,R2,C3]  仅预览，不改选区、不写画布');
  const sessions = cli(['session','list']).filter(s => s.status === 'alive' && s.headless === false &&
    (!values.session || s.sessionId === values.session));
  if (sessions.length !== 1) throw Error('请用 pnpm probe:pcb --list 查看会话，指定 --session ID');
  const refs = values.simulate?.split(/,|\s+/).map(r => r.trim());
  if (refs && (!refs.every(Boolean) || new Set(refs).size !== refs.length)) throw Error('位号为空或重复');
  const code = await bundle(new URL('./pcb-review.mjs', import.meta.url)) + '\nreturn await piLayout.capture(eda);';
  const { scene } = cli(['invoke','--session',sessions[0].sessionId,'--timeout','25000',
    '--code-file','-'], code);
  const { html, ...summary } = await review(scene, refs);
  if (!html) throw Error('未收到预览');
  const root = new URL('../../../', import.meta.url);
  const template = await readFile(new URL('scripts/pcb-copilot/index.html',root),'utf8');
  const page = template.replace('id="review">', () => 'id="review">' + html)
    .replace('正在读取预览…', `只读 · ${refs ? '模拟选区' : '当前选区'} · 未写入画布。目标脚距离不是走线长度，不替代官方 DRC。`)
    .replace(/<button[^]*<\/footer>/,'</footer>');
  await mkdir(new URL('tmp/',root),{recursive:true});
  const out = new URL(`tmp/pcb-review-${Date.now()}.html`,root);
  await writeFile(out,page,{flag:'wx'});
  console.log(refs ? '模拟选区' : '当前选区', summary, fileURLToPath(out));
}
run().catch(e => { console.error(e.message); process.exitCode = 1; });
