import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browseDistilledPack } from '../dist/tools/distilledRagPack.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const realPack = path.resolve(here, '..', '..', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json');

function writeMiniPack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v6-browse-'));
  const file = path.join(dir, 'pack.json');
  const mk = (i, domain, l2, comp, extra = {}) => ({
    id: `sub-${i}`,
    domain,
    family: 'fam',
    l2_category: l2,
    fine_topology: `topo_${i}`,
    title: `Module ${i} ${l2}`,
    scores: { pcb: 4, sch: 4, composite: comp, pcb_tier: 'good', sch_tier: 'good' },
    anchor_ic: { ref: 'U1', value: `IC${i}`, package: 'SOT-23' },
    sch_drawing_rules: ['rule a'],
    pcb_layout_rules: ['rule b'],
    review_pitfalls: [],
    summary_zh: `ldo regulator number ${i}`,
    summary_en: `ldo regulator number ${i}`,
    bom_compact: [],
    key_nets: ['VIN'],
    tags: ['ldo'],
    ...extra,
  });
  const pack = {
    meta: { schema_version: '4.0.0', pack_id: 't', generated_at: '2026-01-01T00:00:00Z', generator: 't', stats: {}, sanitization: {} },
    schemes: [],
    submodules: [
      mk(1, 'power', 'ldo_linear_regulator', 3.5),
      mk(2, 'power', 'dcdc_buck_boost', 4.9),
      mk(3, 'interface', 'usb_type_c', 4.2),
    ],
  };
  fs.writeFileSync(file, JSON.stringify(pack));
  return { dir, file };
}

test('browseDistilledPack：无 query 按 composite 降序，附 facets 与总数', () => {
  const { dir, file } = writeMiniPack();
  try {
    const r = browseDistilledPack({ collection: 'submodules', packPath: file });
    assert.equal(r.available, true);
    assert.equal(r.total, 3);
    assert.equal(r.collectionTotal, 3);
    assert.deepEqual(r.items.map((i) => i.id), ['sub-2', 'sub-3', 'sub-1']);
    assert.equal(r.facets.domains.power, 2);
    assert.equal(r.facets.domains.interface, 1);
    assert.equal(r.items[0].anchor_ic_value, 'IC2');
    assert.equal(r.packVersion, '4.0.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browseDistilledPack：domain / l2 筛选、分页与 facets 保留 domain 计数', () => {
  const { dir, file } = writeMiniPack();
  try {
    const d = browseDistilledPack({ collection: 'submodules', domain: 'power', packPath: file });
    assert.equal(d.total, 2);
    assert.equal(d.facets.domains.interface, 1, 'domain pills keep counts of the other domains');
    assert.deepEqual(Object.keys(d.facets.l2).sort(), ['dcdc_buck_boost', 'ldo_linear_regulator']);
    const l = browseDistilledPack({ collection: 'submodules', l2Category: 'usb_type_c', packPath: file });
    assert.deepEqual(l.items.map((i) => i.id), ['sub-3']);
    const p = browseDistilledPack({ collection: 'submodules', limit: 1, offset: 1, packPath: file });
    assert.equal(p.items.length, 1);
    assert.equal(p.total, 3);
    assert.equal(p.items[0].id, 'sub-3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browseDistilledPack：query 走词法检索；id 返回完整记录；未知 id 为空', () => {
  const { dir, file } = writeMiniPack();
  try {
    const q = browseDistilledPack({ collection: 'submodules', query: 'ldo regulator', packPath: file });
    assert.ok(q.total >= 1);
    assert.ok(q.items.some((i) => i.id === 'sub-1'));
    const one = browseDistilledPack({ collection: 'submodules', id: 'sub-3', packPath: file });
    assert.equal(one.total, 1);
    assert.equal(one.record?.id, 'sub-3');
    assert.deepEqual(one.record?.pcb_layout_rules, ['rule b']);
    const none = browseDistilledPack({ collection: 'submodules', id: 'nope', packPath: file });
    assert.equal(none.total, 0);
    assert.equal(none.record, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browseDistilledPack：缺包优雅降级为 available=false，不抛错、不泄露路径', () => {
  const r = browseDistilledPack({ collection: 'schemes', packPath: path.join(os.tmpdir(), 'no-such-pack-xyz.json') });
  assert.equal(r.available, false);
  assert.equal(r.total, 0);
  assert.deepEqual(r.items, []);
  assert.ok(!JSON.stringify(r).includes('no-such-pack-xyz'));
});

test('browseDistilledPack：真实发行包两类集合均可浏览，数量与 meta 一致', { skip: !fs.existsSync(realPack) }, () => {
  const raw = JSON.parse(fs.readFileSync(realPack, 'utf8'));
  const sub = browseDistilledPack({ collection: 'submodules', packPath: realPack, limit: 5 });
  const sch = browseDistilledPack({ collection: 'schemes', packPath: realPack, limit: 5 });
  assert.equal(sub.collectionTotal, raw.submodules.length);
  assert.equal(sch.collectionTotal, raw.schemes.length);
  assert.equal(sub.items.length, 5);
  assert.ok(Object.keys(sub.facets.l2).length >= 20, 'expect the 28 L2 families to show up');
  const detail = browseDistilledPack({ collection: 'submodules', id: sub.items[0].id, packPath: realPack });
  assert.equal(detail.record?.id, sub.items[0].id);
});

test('daemon 路由接线：/api/knowledge/distilled 为只读 GET 且纳入 authenticated GET 集合', () => {
  const src = fs.readFileSync(path.join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.match(src, /AUTHENTICATED_GET_ROUTES = new Set\(\[[\s\S]*?'\/api\/knowledge\/distilled'/);
  assert.match(src, /urlPath === '\/api\/knowledge\/distilled' && req\.method === 'GET'/);
});
