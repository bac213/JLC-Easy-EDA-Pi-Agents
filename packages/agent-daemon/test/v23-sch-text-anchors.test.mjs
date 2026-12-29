import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSymbolGeometryCache,
  estimateComponentTextBBoxes,
  getSymbolGeometry,
  parseEsymGeometry,
  resolveComponentTextLabels,
} from '../dist/tools/edaGeometry.js';
import { collectPageGeometryContext } from '../dist/tools/edaSchematicWriteService.js';
import { initConnectContext } from '../dist/tools/sch-write/connect/context.js';
import { sandboxSchBlock } from '../dist/tools/schBlockSandbox.js';

const BJT_Q46_NATIVE_GEOM = {
  uuid: 'sym-mmbt3904',
  bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  fullBBox: { minX: -20, minY: -20, maxX: 10, maxY: 20 },
  pins: [
    { pinNumber: '1', pinName: 'B', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'E', x: 0, y: -20, rotation: 270, side: 'bottom', length: 10 },
    { pinNumber: '3', pinName: 'C', x: 0, y: 20, rotation: 90, side: 'top', length: 10 },
  ],
  textAnchors: [
    { key: 'Designator', x: 14, y: 4, rotation: 0, alignHorizontal: 'left', alignVertical: 'middle' },
    { key: 'Name', x: 14, y: -6, rotation: 0, alignHorizontal: 'left', alignVertical: 'middle' },
  ],
};

test('getSymbolGeometry preserves native lib_Symbol.getGeometry textAnchors', async () => {
  clearSymbolGeometryCache();
  const bridge = {
    async callEda(method) {
      if (method === 'lib_Symbol.getGeometry') return BJT_Q46_NATIVE_GEOM;
      return undefined;
    },
  };
  const geom = await getSymbolGeometry(bridge, 'sym-mmbt3904', 'sys-lib');
  assert.ok(geom);
  assert.equal(geom.textAnchors?.length, 2);
  assert.deepEqual(geom.textAnchors[0], {
    key: 'Designator',
    x: 14,
    y: 4,
    rotation: 0,
    alignHorizontal: 'left',
    alignVertical: 'middle',
  });
  assert.deepEqual(geom.textAnchors[1], {
    key: 'Name',
    x: 14,
    y: -6,
    rotation: 0,
    alignHorizontal: 'left',
    alignVertical: 'middle',
  });
});

test('parseEsymGeometry extracts component-level ATTR textAnchors in Format A and Format B', () => {
  const formatA = [
    '["DOCTYPE","SYMBOL","1.1"]',
    '["FONTSTYLE","st_lm",null,null,null,9,0,0,0,0,1,0]',
    '["PART","MMBT3904.1",{"BBOX":[-10,-10,10,10]}]',
    '["PIN","p1",1,1,-20,0,10,0,null,0,0,1]',
    '["ATTR","a1","p1","NUMBER","1",0,1,-15,0,0,"st_lm",0]',
    '["PIN","p2",1,1,0,-20,10,90,null,0,0,1]',
    '["ATTR","a2","p2","NUMBER","2",0,1,0,-15,0,"st_lm",0]',
    '["PIN","p3",1,1,0,20,10,270,null,0,0,1]',
    '["ATTR","a3","p3","NUMBER","3",0,1,0,15,0,"st_lm",0]',
    '["ATTR","t_des","","Designator","Q?",0,1,14,5,0,"st_lm",0]',
    '["ATTR","t_name","","Name","MMBT3904WT1G",0,1,14,-5,0,"st_lm",0]',
    '["ATTR","t_val",null,"Value","hidden",0,0,0,-30,0,"st_lm",0]',
  ].join('\n');
  const gA = parseEsymGeometry('sym-fmt-a', formatA);
  assert.ok(gA);
  assert.equal(gA.textAnchors?.length, 3);
  assert.deepEqual(gA.textAnchors[0], {
    key: 'Designator',
    x: 14,
    y: 5,
    rotation: 0,
    alignHorizontal: 'left',
    alignVertical: 'middle',
    valueVisible: true,
    fontSize: 9,
  });
  assert.equal(gA.textAnchors[2].valueVisible, false);

  const formatB = [
    '{"type":"PART","id":"MMBT3904.1"}||{"BBOX":[-10,-10,10,10]}|',
    '{"type":"PIN","id":"p1"}||{"x":-20,"y":0,"length":10,"rotation":0}|',
    '{"type":"ATTR","id":"pa1"}||{"parentId":"p1","key":"Pin Number","value":"1"}|',
    '{"type":"PIN","id":"p2"}||{"x":0,"y":20,"length":10,"rotation":90}|',
    '{"type":"ATTR","id":"pa2"}||{"parentId":"p2","key":"Pin Number","value":"2"}|',
    '{"type":"PIN","id":"p3"}||{"x":0,"y":-20,"length":10,"rotation":270}|',
    '{"type":"ATTR","id":"pa3"}||{"parentId":"p3","key":"Pin Number","value":"3"}|',
    '{"type":"ATTR","id":"ta1"}||{"parentId":"","key":"Designator","value":"Q?","positionX":15,"positionY":-4,"angle":0,"alignMode":2,"valueVisible":true}|',
    '{"type":"ATTR","id":"ta2"}||{"parentId":null,"key":"Name","value":"MMBT3904","positionX":15,"positionY":6,"angle":0,"alignMode":2,"valueVisible":true}|',
  ].join('\n');
  const gB = parseEsymGeometry('sym-fmt-b', formatB);
  assert.ok(gB);
  assert.equal(gB.textAnchors?.length, 2);
  // Format B defaults to Y-down -> Y flips to +Y up
  assert.deepEqual(gB.textAnchors[0], {
    key: 'Designator',
    x: 15,
    y: 4,
    rotation: 0,
    alignHorizontal: 'left',
    alignVertical: 'middle',
    valueVisible: true,
  });
  assert.equal(gB.textAnchors[1].y, -6);
});

test('resolveComponentTextLabels puts Q46 labels on right, flips on mirror/180, falls back to pin-free side, and stacks rotated 2-pin passives right', () => {
  const ox = 300;
  const oy = 200;
  const body = { minX: ox - 10, minY: oy - 10, maxX: ox + 10, maxY: oy + 10 };
  const full = { minX: ox - 20, minY: oy - 20, maxX: ox + 10, maxY: oy + 20 };

  // 1. Anchored Q46 at rot=0: right side
  const rightLabels = resolveComponentTextLabels(body, full, 3, 'Q46', 'MMBT3904WT1G', {
    originX: ox,
    originY: oy,
    rotation: 0,
    mirror: false,
    textAnchors: BJT_Q46_NATIVE_GEOM.textAnchors,
  });
  assert.equal(rightLabels.length, 2);
  assert.ok(rightLabels.every((l) => l.x > body.maxX && l.alignHorizontal === 'left'));
  assert.ok(rightLabels.every((l) => l.bbox.minX > body.maxX));

  // 2. Mirrored Q46: flips to LEFT with right alignment extending outward
  const mirrorLabels = resolveComponentTextLabels(body, full, 3, 'Q46', 'MMBT3904WT1G', {
    originX: ox,
    originY: oy,
    rotation: 0,
    mirror: true,
    textAnchors: BJT_Q46_NATIVE_GEOM.textAnchors,
  });
  assert.ok(mirrorLabels.every((l) => l.x < body.minX && l.alignHorizontal === 'right'));
  assert.ok(mirrorLabels.every((l) => l.bbox.maxX < body.minX));

  // 3. 180-rotated Q46: flips to LEFT upright (rotation=0)
  const rot180Labels = resolveComponentTextLabels(body, full, 3, 'Q46', 'MMBT3904WT1G', {
    originX: ox,
    originY: oy,
    rotation: 180,
    mirror: false,
    textAnchors: BJT_Q46_NATIVE_GEOM.textAnchors,
  });
  assert.ok(rot180Labels.every((l) => l.x < body.minX && l.alignHorizontal === 'right' && l.rotation === 0));

  // 4. Unanchored 3-pin BJT fallback (pins on left/top/bottom -> RIGHT is pin-free)
  const fbBboxes = estimateComponentTextBBoxes(body, full, 3, 'Q46', 'MMBT3904WT1G', {
    pins: [
      { x: ox - 20, y: oy, rotation: 180 },
      { x: ox, y: oy - 20, rotation: 270 },
      { x: ox, y: oy + 20, rotation: 90 },
    ],
  });
  assert.equal(fbBboxes.length, 2);
  assert.ok(fbBboxes.every((b) => b.minX > body.maxX), 'fallback must sit to the right of Q46, not top/bottom');

  // 5. Horizontally-authored 2-pin resistor rotated 90° (vertical R469): both stacked on RIGHT
  const rBody = { minX: ox - 6, minY: oy - 15, maxX: ox + 6, maxY: oy + 15 };
  const rFull = { minX: ox - 6, minY: oy - 25, maxX: ox + 6, maxY: oy + 25 };
  const rLabels = resolveComponentTextLabels(rBody, rFull, 2, 'R469', '100kΩ', {
    originX: ox,
    originY: oy,
    rotation: 90,
    mirror: false,
    textAnchors: [
      { key: 'Designator', x: 0, y: 10, rotation: 0, alignHorizontal: 'center', alignVertical: 'bottom' },
      { key: 'Name', x: 0, y: -10, rotation: 0, alignHorizontal: 'center', alignVertical: 'top' },
    ],
  });
  assert.equal(rLabels.length, 2);
  assert.ok(rLabels.every((l) => l.x > rBody.maxX && l.alignHorizontal === 'left'));
});

test('collectPageGeometryContext reads live sch_PrimitiveAttribute positions and feeds context textSoftBoxes', async () => {
  const bridge = {
    async callEda(method) {
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          {
            primitiveId: 'pQ46',
            componentType: 'part',
            designator: 'Q46',
            name: '={Value}',
            x: 300,
            y: 200,
            rotation: 0,
            mirror: false,
            otherProperty: { Value: 'MMBT3904WT1G' },
          },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: 'B', x: 280, y: 200, rotation: 180 },
          { pinNumber: '2', pinName: 'E', x: 300, y: 180, rotation: 270 },
          { pinNumber: '3', pinName: 'C', x: 300, y: 220, rotation: 90 },
        ];
      }
      if (method === 'sch_PrimitiveAttribute.getAll') {
        return [
          {
            primitiveId: 'a1',
            parentPrimitiveId: 'pQ46',
            key: 'Designator',
            value: 'Q46',
            x: 318,
            y: 205,
            rotation: 0,
            alignMode: 2,
            valueVisible: true,
          },
          {
            primitiveId: 'a2',
            parentPrimitiveId: 'pQ46',
            key: 'Name',
            value: '={Value}',
            x: 318,
            y: 195,
            rotation: 0,
            alignMode: 2,
            valueVisible: true,
          },
          {
            primitiveId: 'a3',
            parentPrimitiveId: 'pQ46',
            key: 'Value',
            value: 'IGNORED_DUPE',
            x: 200,
            y: 100,
            rotation: 0,
            alignMode: 2,
            valueVisible: false,
          },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      return undefined;
    },
  };

  const pageCtx = await collectPageGeometryContext(bridge);
  assert.equal(pageCtx.obstacles.length, 1);
  const q46 = pageCtx.obstacles[0];
  assert.equal(q46.textLabels?.length, 2);
  assert.equal(q46.textLabels[0].text, 'Q46');
  assert.equal(q46.textLabels[0].x, 318);
  assert.equal(q46.textLabels[1].text, 'MMBT3904WT1G');
  assert.equal(q46.textLabels[1].x, 318);

  const init = await initConnectContext(bridge, {});
  assert.equal(init.ok, true);
  assert.ok(init.ctx.textSoftBoxes.length === 2);
  assert.ok(
    init.ctx.textSoftBoxes.every((b) => b.minX >= 318),
    'A* textSoftBoxes must protect live right-side Q46 labels, not stale bottom box',
  );
});

test('sandboxSchBlock renders and protects Q46 right-side textAnchors', async () => {
  const cached = {
    blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
    normalizedNets: [],
    slotByRef: new Map([['Q46', { ref: 'Q46', x: 300, y: 200, rotation: 0 }]]),
    geomByRef: new Map([['Q46', BJT_Q46_NATIVE_GEOM]]),
    specByRef: new Map([['Q46', { ref: 'Q46', value: 'MMBT3904WT1G' }]]),
    deviceByRef: new Map([['Q46', { uuid: 'd-q46', libraryUuid: 'sys', name: 'MMBT3904WT1G', geometry: BJT_Q46_NATIVE_GEOM }]]),
    pageName: 'P1_Power',
    pageUuid: 'pg-q46',
    createdAt: Date.now(),
  };

  const res = await sandboxSchBlock({
    target_page: 'P1_Power',
    block_id: 99,
    refs: ['Q46'],
    work: [
      { name: 'VDD_5V', kind: 'flags', pins: ['Q46.3'] },
      { name: 'GND', kind: 'flags', pins: ['Q46.2'] },
      { name: 'PMIC_EXT_EN', kind: 'ports', pins: ['Q46.1'], dir: 'IN' },
    ],
    cached_blueprint: cached,
  });

  assert.equal(res.ok, true);
  assert.ok(res.preview_png_base64 && res.preview_png_base64.length > 200);
  // Union bbox must extend rightward to cover Q46's MMBT3904WT1G right-side label (314 + ~73 = ~387)
  assert.ok(res.bbox[2] >= 370, `expected sandbox bbox maxX to include right-side MMBT3904WT1G label, got ${res.bbox[2]}`);
});
