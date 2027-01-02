// Only capture a single matching GUI board. Never write the editor or its
// workspace. The immutable copy includes local project data, keep it private.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CliMcpTransport } from '../dist/bridge/cliTransport.js';
import { listPcbGuiSessions } from '../dist/pcb/guiSessions.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { physicalInputs, planPhysical } from '../dist/pcb/block-first/physicalPlan.js';
import { clockInput } from './whole-board-input.mjs';

const [workspace,outputRoot]=process.argv.slice(2);
assert(workspace&&outputRoot,'Expected the radio clock workspace and a private output directory');
const root=path.resolve(outputRoot),proj=path.resolve(workspace);
const relative=path.relative(proj,root);
assert(path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep),'Keep snapshots outside the source project');
const cli=new CliMcpTransport();
try {
  const sessions=await listPcbGuiSessions(cli);
  assert.equal(sessions.length,1,'Expected a single open radio clock session');
  const svc=createPcbPatchService(cli,fn=>fn());
  const {scene}=await svc.captureLiveScene(sessions[0].id);
  assert.equal(scene.parts.length,207);
  const input=physicalInputs(proj,undefined,scene.parts);
  const {coverage}=planPhysical(input);
  assert.equal(coverage.missing.length+coverage.extra.length,0);
  assert.equal(input.circuits.length,5);
  const agent=path.join(proj,'.eda-agent');
  const files=['pcb-brief.yaml','pcb-constraints.yaml',
    ...input.brief.modules.map(m=>'modules/'+m.id+'/circuit.yaml'),
    ...fs.readdirSync(path.join(agent,'pcb-blocks')).filter(f=>f.endsWith('.json')).sort().map(f=>'pcb-blocks/'+f)];
  const copies=[['scene.json',Buffer.from(JSON.stringify(scene))],
    ...files.map(f=>['.eda-agent/'+f,fs.readFileSync(path.join(agent,f))])];
  const hash=createHash('sha256');
  for (const [name,buf] of copies) hash.update(name).update(String(buf.length)).update(buf);
  const dir=path.join(root,hash.digest('hex').slice(0,16));
  fs.mkdirSync(root,{recursive:true});
  fs.mkdirSync(dir);
  for (const [name,buf] of copies) {
    const target=path.join(dir,name);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,buf,{flag:'wx'});
  }
  const {summary}=clockInput(dir);
  console.log(JSON.stringify({dir,parts:summary.parts,pads:summary.pads,snapshot:summary.snapshot,
    non_ground:summary.non_ground,original_open:summary.original_open}));
} finally {
  cli.dispose();
}
