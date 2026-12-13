// Runs inside JLCEDA. No storage, no canvas writes, no per-component getAllPins() loop.
export async function readPlacement(eda, all, summarize, withBounds, stillHere) {
  function components(items) {
    const ordered = rows => rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return ordered(items.map(item => ({
      ...summarize(item),
      contacts: ordered(item.getState_Pads().map(p => ({ id: p.primitiveId, number: p.padNumber, net: p.net }))),
    })));
  }
  const parts = components(all);
  // 4.1.128: footprint vias also appear under getState_Pads(). Identify them via
  // the typed via API, not via a fictitious pin number or a missing pad shape.
  const vias = (await eda.pcb_PrimitiveVia.getAll()).map(v => ({
    id: v.getState_PrimitiveId(), net: v.getState_Net(), x: v.getState_X(), y: v.getState_Y(),
    diameter: v.getState_Diameter(), hole: v.getState_HoleDiameter(),
  }));
  const viaIds = new Set(vias.map(v => v.id));
  const keys = parts.flatMap(part => part.contacts.map(pin => part.id + pin.id)).filter(id => !viaIds.has(id));
  const pads = [], official = [];
  for (let i = 0; i < keys.length; i += 512) {
    const batch = await eda.pcb_PrimitivePad.get(keys.slice(i, i + 512));
    if (!Array.isArray(batch)) throw new Error('Missing PCB pad batch');
    for (const pad of batch) {
      const row = { id: pad.getState_PrimitiveId(), number: pad.getState_PadNumber(), net: pad.getState_Net(),
        x: pad.getState_X(), y: pad.getState_Y(), rotation: pad.getState_Rotation(), layer: pad.getState_Layer() };
      if (withBounds) {
        const shape = pad.getState_Pad(), special = pad.getState_SpecialPad();
        // 4.1.128 can report mixed units within the same through-hole shape tuple.
        // Do not guess conversions or approximate arbitrary polygons by their center.
        const [kind, width, height] = Array.isArray(shape) ? shape : [];
        if ([1, 2].includes(row.layer) && !pad.getState_Hole() && !special?.length &&
            ['RECT', 'ELLIPSE', 'OVAL'].includes(kind) && [width, height].every(v => Number.isFinite(v) && v > 0)) {
          row.shape = { kind, width, height };
        } else official.push(row);
      }
      pads.push(row);
    }
  }
  for (let i = 0; i < official.length; i += 4) {
    if (!await stillHere()) throw new Error('PCB changed during bounds capture');
    await Promise.all(official.slice(i, i + 4).map(async row => {
      row.bbox = await eda.pcb_Primitive.getPrimitivesBBox([row.id]);
      if (!row.bbox) throw new Error('No official pad bounds: ' + row.id);
    }));
  }
  if (JSON.stringify(parts) !== JSON.stringify(components(await eda.pcb_PrimitiveComponent.getAll()))) {
    throw new Error('PCB changed during placement capture');
  }
  return { parts, pads, vias };
}
