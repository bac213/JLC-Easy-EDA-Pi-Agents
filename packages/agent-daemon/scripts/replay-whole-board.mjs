// Usage from packages/agent-daemon after bun run build:
// node scripts/replay-whole-board.mjs clock SNAPSHOT_DIR NEW_OUTPUT_DIR [budget_ms] [rounds]
// node scripts/replay-whole-board.mjs 555 EXAMPLE.epro2 NEW_OUTPUT_DIR [budget_ms] [rounds]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { clockInput } from './whole-board-input.mjs';
import { local, joint } from './whole-board-trials.mjs';
const [board,source,destination,ms='90000',count='2']=process.argv.slice(2);
const budget=Number(ms),rounds=Number(count);
assert(['clock','555'].includes(board)&&source&&destination);
assert(Number.isInteger(budget)&&budget>=10000&&budget<=90000&&Number.isInteger(rounds)&&rounds>0);
const cfg=board==='clock'?clockInput(path.resolve(source)):(await import('./whole-board-555.mjs')).exampleInput(source);
const output=path.resolve(destination);
fs.mkdirSync(output);
const record={board:cfg.summary,budget,rounds,cpu:os.cpus()[0].model,node:process.version,runs:[]};
const write=()=>fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(record,null,2)+'\n');
write();
for (let i=0;i<rounds;i++) {
  const order=['legacy','regroup','joint','controller'];
  if (i%2) order.reverse();
  const results={};
  record.runs.push(results);
  for (const name of order) {
    const dir=path.join(output,i+'-'+name);
    const result=name==='legacy'||name==='regroup'?await local(cfg,name==='regroup',budget):
      await joint(cfg,dir,budget,name==='controller');
    results[name]=result;
    write();
    console.log(i+1,name,result.retained,result.display_nets,result.solve_ms,result.elapsed_ms,result.example??'');
  }
}
