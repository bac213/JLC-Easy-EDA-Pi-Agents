// This function runs inside the editor. Return selected metadata and only those
// outside pad contacts that share a named net with a selected component.
export function readTopology(selected, all, vias = []) {
  const viaIds = new Set(vias.map(v => v.id));
  function padsOf(item) {
    const pads = item.getState_Pads();
    if (!Array.isArray(pads)) throw new Error('Missing pads');
    const parent = item.getState_PrimitiveId();
    const pins = pads.filter(p => !viaIds.has(parent + (p.primitiveId ?? p.id)));
    return pins.map(pad => {
      // 4.1.128: selectControl returns num/id; getAll returns padNumber/primitiveId.
      const num = String(pad.num ?? pad.padNumber ?? '');
      const net = pad.net ?? '';
      if (!num || typeof net !== 'string') throw new Error('Missing pad number or invalid net');
      return { num, net };
    });
  }
  const signature = pads => JSON.stringify(pads.map(p => JSON.stringify([p.num, p.net])).sort());
  const parts = selected.filter(c => c.getState_PrimitiveType() === 'Component').map(c => {
    const props = c.getState_OtherProperty?.() ?? {};
    return {
      id: c.getState_PrimitiveId(), ref: c.getState_Designator() || null,
      mpn: c.getState_ManufacturerId?.() || null, supplierId: c.getState_SupplierId?.() || null,
      value: props.Value ?? null, footprint: c.getState_Footprint?.()?.name || props.Footprint || props['Supplier Footprint'] || null,
      pads: padsOf(c),
    };
  });
  const pending = new Map(parts.map(p => [p.id, p]));
  const nets = new Set(parts.flatMap(c => c.pads.map(p => p.net)).filter(Boolean));
  const outside = [];
  const seen = new Set();
  for (const c of all) {
    const id = c.getState_PrimitiveId();
    if (!id || seen.has(id)) throw new Error('Invalid batch component identity');
    seen.add(id);
    const pads = padsOf(c);
    const part = pending.get(id);
    if (part) {
      if (signature(pads) !== signature(part.pads)) throw new Error('Inconsistent pin maps');
      pending.delete(id);
    } else {
      const contacts = pads.filter(p => nets.has(p.net));
      if (contacts.length) outside.push({ id, ref: c.getState_Designator() || null, pads: contacts });
    }
  }
  if (pending.size) throw new Error('Incomplete component batch');
  return { parts, outside, boardCount: all.length };
}

// Only propose direct neighbours. Shared rails, high fanout and multiple ICs are
// not evidence of exclusive ownership. A component's drawing position is irrelevant.
export function analyzeTopology({ parts, outside, boardCount }) {
  const byNet = new Map();
  for (const [side, rows] of [['selected', parts], ['external', outside]]) {
    for (const { id, ref, pads } of rows) {
      for (const { num, net } of pads) {
        if (!net) continue;
        if (!byNet.has(net)) byNet.set(net, { name: net, selected: [], external: [] });
        byNet.get(net)[side].push({ id, ref, num });
      }
    }
  }
  const isIc = p => /^U\d/i.test(p.ref ?? '');
  const anchors = parts.filter(isIc);
  const candidates = [];
  const unresolved = [];
  for (const part of parts) {
    if (isIc(part)) continue;
    const evidence = new Map();
    for (const { net } of part.pads) {
      if (!net || /^(?:(?:A|D|P)?GND|VCC|VDD|VSS|[AD]?\d+V\d*)(?:$|_)/i.test(net)) continue;
      const { selected, external } = byNet.get(net);
      if (new Set([...selected, ...external].map(p => p.id)).size > 8 || external.some(isIc)) continue;
      for (const contact of selected.filter(isIc)) {
        if (!evidence.has(contact.id)) evidence.set(contact.id, []);
        evidence.get(contact.id).push({ net, pin: contact.num });
      }
    }
    if (evidence.size === 1) {
      const [[anchorId, contacts]] = evidence;
      candidates.push({ id: part.id, ref: part.ref, anchorId, contacts });
    } else unresolved.push({ id: part.id, ref: part.ref });
  }
  return { boardCount, parts, nets: [...byNet.values()], anchors: anchors.map(c => ({ id: c.id, ref: c.ref })), candidates, unresolved };
}
