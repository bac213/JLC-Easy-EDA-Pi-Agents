import assert from 'node:assert/strict';
import test from 'node:test';
const {
  createNetPortWithVisibleName,
  ensureNameShowingNetPortBindings,
  estimatePortBBox,
  netPortDeviceHidesName,
} = await import('../src/tools/edaSchematicWriteService.ts');
const { dedupeAlreadyWiredPortEndpoints } = await import('../src/tools/sch-write/connect/portPlacer.ts');

const LIB = '0819f05c4eef4c71ace90d822a990e87';

const REAL_OUT = {
  uuid: '37fdad6e99f54a4f9aa717ea09794ac1',
  libraryUuid: LIB,
  classification: 'IC',
  ordinal: 1,
  name: 'OUT',
  symbolName: 'OUT',
  symbolUuid: '6629f69e1f32616b',
  imageUuid: null,
  description: 'netport-out',
  otherProperty: { Description: 'netport-out' },
  symbol: { uuid: '6629f69e1f32616b', libraryUuid: LIB, name: 'OUT' },
};
const REAL_BI = {
  uuid: 'c3a6afb3e24444aebf6b3694968d0f81',
  libraryUuid: LIB,
  classification: 'IC',
  ordinal: 2,
  name: 'BI',
  symbolName: 'BI',
  symbolUuid: '67de4661f76c2135',
  imageUuid: null,
  description: 'netport-bi',
  otherProperty: { Description: 'netport-bi' },
  symbol: { uuid: '67de4661f76c2135', libraryUuid: LIB, name: 'BI' },
};

// Decoys that must never be selected: same-ish names, but not the net-port devices.
const DECOYS = [
  { uuid: 'd1', libraryUuid: LIB, name: 'Netport-OUT', symbolName: 'Netport-OUT', description: 'Netport-OUT' },
  { uuid: 'd2', libraryUuid: LIB, name: 'Netport-BI', symbolName: 'Netport-BI', description: 'Netport-BI' },
  { uuid: 'd3', libraryUuid: LIB, name: 'OUTPORT', symbolName: 'OUTPORT', description: '' },
  { uuid: 'd4', libraryUuid: LIB, name: 'OUT', symbolName: 'OUT', description: 'output-terminal' },
  { uuid: 'd5', libraryUuid: LIB, name: 'BI', symbolName: 'BI', description: '' },
];

function makeBridge(entriesByKeyword, { setThrows = false, wrapData = false } = {}) {
  const calls = [];
  return {
    calls,
    async callEda(method, args = []) {
      calls.push({ method, args });
      if (method === 'lib_Device.search') {
        const list = entriesByKeyword[args[0]] ?? [];
        return wrapData ? { data: list } : list;
      }
      if (method.startsWith('sch_PrimitiveComponent.setNetPortComponentUuid_')) {
        if (setThrows) throw new Error('获取器件详情失败');
        return true;
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
}

const setCalls = (bridge) =>
  bridge.calls.filter((c) => c.method.startsWith('sch_PrimitiveComponent.setNetPortComponentUuid_'));

// NOTE: this test must stay FIRST — the resolver caches a complete result at module level.
test('未命中名称可见器件时只告警、不改绑（且不污染缓存）', async () => {
  const bridge = makeBridge({
    网络端口: DECOYS,
    'netport-out': DECOYS,
    'netport-bi': DECOYS,
    Netport: DECOYS,
  });
  const res = await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']);
  assert.deepEqual(res.applied, []);
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /未找到名称可见的 OUT 端口器件/);
  assert.match(res.warnings[1], /未找到名称可见的 BI 端口器件/);
  assert.equal(setCalls(bridge).length, 0);
});

test('命中时用 lib_Device.search 的完整条目调用 setNetPortComponentUuid_OUT/_BI', async () => {
  const bridge = makeBridge({
    网络端口: [DECOYS[0], DECOYS[4], REAL_BI],
    'netport-out': [DECOYS[0], DECOYS[3], REAL_OUT],
    'netport-bi': [],
    Netport: DECOYS,
  });
  const res = await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']);
  assert.deepEqual(res.applied, ['OUT', 'BI']);
  assert.deepEqual(res.warnings, []);

  const calls = setCalls(bridge);
  assert.deepEqual(
    calls.map((c) => c.method).sort(),
    ['sch_PrimitiveComponent.setNetPortComponentUuid_BI', 'sch_PrimitiveComponent.setNetPortComponentUuid_OUT'],
  );
  // A bare { libraryUuid, uuid } fails with "获取器件详情失败" — the FULL search entry must be passed.
  for (const c of calls) {
    assert.equal(c.args.length, 1);
    const entry = c.args[0];
    assert.ok(entry.symbol && entry.otherProperty, 'must pass the full lib_Device.search entry');
  }
  assert.deepEqual(
    calls.find((c) => c.method.endsWith('_OUT')).args[0],
    REAL_OUT,
  );
  assert.deepEqual(
    calls.find((c) => c.method.endsWith('_BI')).args[0],
    REAL_BI,
  );
});

test('空方向列表不触发任何 EDA 调用（IN 端口保持默认器件）', async () => {
  const bridge = makeBridge({});
  const res = await ensureNameShowingNetPortBindings(bridge, []);
  assert.deepEqual(res.applied, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(bridge.calls.length, 0);
});

test('绑定调用失败时降级为告警，不抛出', async () => {
  const bridge = makeBridge(
    {
      网络端口: [REAL_BI],
      'netport-out': [REAL_OUT],
      'netport-bi': [],
      Netport: [],
    },
    { setThrows: true },
  );
  const res = await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']);
  assert.deepEqual(res.applied, []);
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /绑定名称可见的 OUT 端口器件失败：获取器件详情失败/);
});

// Measured on live EasyEDA Pro (name-showing OUT/BI devices): body ends ~40 units out, the net name
// starts 45 units out (40 for BI) and advances ~5.92 units/char; 26 uppercase chars ended at 198.6.
// Horizontal ports keep ±4.5 height so adjacent 10-unit IC pins stay parallel; vertical ports (90°/270°)
// use ±6.5 width so two 10-unit-spaced vertical ports (e.g. x=760 vs x=770) are flagged as colliding.
test('无名称时保持原有 50 单位外形盒（向后兼容）', () => {
  assert.deepEqual(estimatePortBBox(0, 100, 200), { minX: 98, minY: 195.5, maxX: 150, maxY: 204.5 });
  assert.deepEqual(estimatePortBBox(90, 100, 200), { minX: 93.5, minY: 198, maxX: 106.5, maxY: 250 });
});

test('有网络名时避让盒沿端口方向扩展，垂直方向不变', () => {
  const reach = 45 + 6 * 6; // 'CAN_TX'
  assert.deepEqual(estimatePortBBox(0, 100, 200, 'CAN_TX'), {
    minX: 98,
    minY: 195.5,
    maxX: 100 + reach,
    maxY: 204.5,
  });
  assert.deepEqual(estimatePortBBox(180, 100, 200, 'CAN_TX'), {
    minX: 100 - reach,
    minY: 195.5,
    maxX: 102,
    maxY: 204.5,
  });
  assert.deepEqual(estimatePortBBox(90, 100, 200, 'CAN_TX'), {
    minX: 93.5,
    minY: 198,
    maxX: 106.5,
    maxY: 200 + reach,
  });
  assert.deepEqual(estimatePortBBox(270, 100, 200, 'CAN_TX'), {
    minX: 93.5,
    minY: 200 - reach,
    maxX: 106.5,
    maxY: 202,
  });
});

test('扩展量覆盖实测文字末端，且不放大垂直范围（10 单位间距端口仍可并行）', () => {
  const long = estimatePortBBox(0, 0, 0, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.ok(long.maxX >= 198.6, `26 字符文字实测末端 198.6，实际 ${long.maxX}`);
  assert.ok(long.maxX <= 205, `不应过度保守，实际 ${long.maxX}`);
  assert.equal(long.minY, -4.5);
  assert.equal(long.maxY, 4.5);

  const a = estimatePortBBox(0, 0, 0, 'UART_TX');
  const b = estimatePortBBox(0, 0, 10, 'UART_RX');
  assert.ok(a.maxY < b.minY, '相邻 10 单位间距端口不得因文字高度误判为碰撞');
});

test('仅默认的 Netport-OUT / Netport-BI 判定为隐藏名称', () => {
  assert.equal(netPortDeviceHidesName('Netport-OUT'), true);
  assert.equal(netPortDeviceHidesName('Netport-BI'), true);
  assert.equal(netPortDeviceHidesName('netport-out'), true);
  assert.equal(netPortDeviceHidesName('OUT'), false);
  assert.equal(netPortDeviceHidesName('BI'), false);
  assert.equal(netPortDeviceHidesName('Netport-IN'), false);
  assert.equal(netPortDeviceHidesName('Netport-HIZ'), false);
});

test('结果缓存后不再重复搜索，但仍按方向执行绑定', async () => {
  const primer = makeBridge({
    网络端口: [REAL_BI],
    'netport-out': [REAL_OUT],
    'netport-bi': [],
    Netport: [],
  });
  await ensureNameShowingNetPortBindings(primer, ['OUT', 'BI']);

  const cached = makeBridge({}, { wrapData: true });
  const res = await ensureNameShowingNetPortBindings(cached, ['OUT', 'BI']);
  assert.deepEqual(res.applied, ['OUT', 'BI']);
  assert.deepEqual(res.warnings, []);
  assert.equal(
    cached.calls.filter((c) => c.method === 'lib_Device.search').length,
    0,
    'library entries must be cached instead of re-searched on every port',
  );
  assert.equal(setCalls(cached).length, 2);
});

test('SESSION_DEAD 瞬态失败时自动重试绑定 OUT 显名器件', async () => {
  let outAttempts = 0;
  const bridge = {
    calls: [],
    async callEda(method, args = []) {
      this.calls.push({ method, args });
      if (method === 'sch_PrimitiveComponent.setNetPortComponentUuid_OUT') {
        outAttempts++;
        if (outAttempts === 1) {
          throw new Error("[SESSION_DEAD] session 'f957c1da-b229-457c-b176-f088dc371e0f' render is gone; create a new session");
        }
        return true;
      }
      if (method === 'sch_PrimitiveComponent.setNetPortComponentUuid_BI') {
        return true;
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  const res = await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']);
  assert.deepEqual(res.applied, ['OUT', 'BI']);
  assert.deepEqual(res.warnings, []);
  assert.equal(outAttempts, 2);
});

test('createNetPortWithVisibleName 检出无名 Netport-OUT 时自动重绑并删旧重建', async () => {
  let createCount = 0;
  const deletedIds = [];
  let reboundOut = false;
  const bridge = {
    async callEda(method, args = []) {
      if (method === 'sch_PrimitiveComponent.createNetPort') {
        createCount++;
        if (createCount === 1) {
          return { primitiveId: 'blank_port_1', name: 'Netport-OUT', rotation: 0 };
        }
        return { primitiveId: 'visible_port_2', name: 'OUT', rotation: 0 };
      }
      if (method === 'sch_PrimitiveComponent.setNetPortComponentUuid_OUT') {
        reboundOut = true;
        return true;
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        deletedIds.push(args[0]);
        return true;
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  const created = await createNetPortWithVisibleName(bridge, 'OUT', 'VBAT_SENSE', 960, 610, 0, false, 8000);
  assert.equal(reboundOut, true);
  assert.equal(createCount, 2);
  assert.deepEqual(deletedIds, [['blank_port_1']]);
  assert.equal(created?.primitiveId, 'visible_port_2');
  assert.equal(created?.name, 'OUT');
});

test('dedupeAlreadyWiredPortEndpoints 对已物理连通的 4 个 VBAT_SENSE 引脚只保留 1 个最清晰水平端口，且保留孤立岛', () => {
  const drawnWires = [
    // R2.2(840,670) -> R3.1(840,610) -> C9.1(900,610) -> TP3.1(960,610)
    { a: { x: 840, y: 670 }, b: { x: 840, y: 610 }, net: 'VBAT_SENSE' },
    { a: { x: 840, y: 610 }, b: { x: 960, y: 610 }, net: 'VBAT_SENSE' },
  ];
  const endpoints = [
    { x: 840, y: 670, rotation: 270, hasPinDirection: true, label: 'R2.2' },
    { x: 840, y: 610, rotation: 90, hasPinDirection: true, label: 'R3.1' },
    { x: 900, y: 610, rotation: 90, hasPinDirection: true, label: 'C9.1' },
    { x: 960, y: 610, rotation: 180, hasPinDirection: true, label: 'TP3.1' },
  ];
  const res = dedupeAlreadyWiredPortEndpoints(drawnWires, endpoints, 'VBAT_SENSE', 'OUT');
  assert.equal(res.kept.length, 1);
  assert.equal(res.collapsedGroups.length, 1);
  assert.equal(res.collapsedGroups[0].length, 4);

  // Disconnected island on same net keeps its own port
  const withIsland = [
    ...endpoints,
    { x: 300, y: 400, rotation: 0, hasPinDirection: true, label: 'U1.5' },
  ];
  const res2 = dedupeAlreadyWiredPortEndpoints(drawnWires, withIsland, 'VBAT_SENSE', 'OUT');
  assert.equal(res2.kept.length, 2);

  // If a port anchor already covers the wire group, skip creating any new duplicate port
  const res3 = dedupeAlreadyWiredPortEndpoints(drawnWires, endpoints, 'VBAT_SENSE', 'OUT', [{ x: 900, y: 610 }]);
  assert.equal(res3.kept.length, 0);
  assert.equal(res3.skippedAlreadyCovered.length, 4);
});
