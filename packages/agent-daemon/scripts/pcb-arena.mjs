// M2c-D. Each step is serialized into a CLI invoke. Only for a fresh, synthetic headless project.
export async function arenaExperiment(eda, pcbType, { project, name, step, state, reopen }) {
  const pc = eda.dmt_Pcb, pr = eda.dmt_Project, editor = eda.dmt_EditorControl;
  const lines = eda.pcb_PrimitiveLine, doc = eda.pcb_Document;
  const check = (v, msg) => { if (!v) throw new Error(msg); };
  const p = await pr.getCurrentProjectInfo();
  check(project && p?.uuid === project && name && p.friendlyName === name, 'wrong project');
  const tabs = new Map(), timings = { open: [], activate: [] };
  async function guard(uuid) {
    const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    const q = await pc.getCurrentPcbInfo();
    check(uuid && d?.documentType === pcbType && d.uuid === uuid && d.parentProjectUuid === project &&
      d.tabId && tabs.get(uuid) === d.tabId && q?.uuid === uuid && q.parentProjectUuid === project, 'wrong canvas');
  }
  async function focus(uuid) {
    const start = Date.now(), existing = tabs.has(uuid);
    if (existing) check(await editor.activateDocument(tabs.get(uuid)), 'activate failed');
    else tabs.set(uuid, await editor.openDocument(uuid));
    check(tabs.get(uuid) && await editor.waitForDocumentReady(tabs.get(uuid), 10000), 'not ready');
    await guard(uuid);
    timings[existing ? 'activate' : 'open'].push(Date.now() - start);
  }
  async function read(uuid, x, id) {
    await guard(uuid);
    const list = await lines.getAll();
    await guard(uuid);
    check(Array.isArray(list) && list.length === (x === null ? 0 : 1), 'unexpected line count');
    if (x === null) return;
    const l = list[0], found = l.getState_PrimitiveId();
    check(found && (!id || id === found) && l.getState_Net() === 'ARENATEST' && l.getState_Layer() === 1 &&
      l.getState_StartX() === 100 && l.getState_StartY() === 100 && l.getState_EndX() === x &&
      l.getState_EndY() === 100 && l.getState_LineWidth() === 10, 'line mismatch: expected endX=' + x);
    return { uuid, id: found, x: l.getState_EndX() };
  }
  async function visit(line) {
    await focus(line.uuid);
    return read(line.uuid, line.x, line.id);
  }
  async function verify({ main, a, b, board }) {
    const all = await pc.getAllPcbsInfo();
    check(all.length === 3 && new Set(all.map(q => q.uuid)).size === 3, 'bad slot count');
    for (const [line, title, parent] of [[a, '_arena_1'], [b, '_arena_2'], [main, 'PCB1', board]]) {
      const q = all.find(t => t.uuid === line.uuid);
      check(q?.name === title && q.parentProjectUuid === project && q.parentBoardName === parent, 'bad board binding');
      await visit(line);
    }
  }
  if (step === 'reopen') {
    check(reopen, 'missing baseline');
    await verify(reopen);
    return { reopened: true, timings };
  }
  const initial = await pc.getAllPcbsInfo();
  const root = initial[0];

  async function seed(uuid) {
    await focus(uuid);
    await read(uuid, null);
    await lines.create('ARENATEST', 1, 100, 100, 420, 100, 10);
    const line = await read(uuid, 420);
    check(await doc.save(), 'save failed');
    return line;
  }
  if (step === 'seed') {
    check(initial.length === 1 && root.name === 'PCB1' && root.parentBoardName && root.parentProjectUuid === project,
      'not a fresh fixture');
    return { base: await seed(root.uuid), board: root.parentBoardName, openMs: timings.open[0] };
  }
  const { base, board, first, second } = state;
  const mainInfo = initial.find(q => q.uuid === base.uuid);
  check(mainInfo?.name === 'PCB1' && mainInfo.parentBoardName === board && mainInfo.parentProjectUuid === project,
    'main binding changed');
  const count = 1 + Number(!!first) + Number(!!second);
  check(initial.length === count && new Set([base.uuid, first, second].filter(Boolean)).size === count, 'slot conflict');
  for (const [uuid, title] of [[first, '_arena_1'], [second, '_arena_2']]) {
    if (!uuid) continue;
    const q = initial.find(t => t.uuid === uuid);
    check(q && q.parentProjectUuid === project && !q.parentBoardName, 'slot not detached');
    if (step === 'rename' && uuid === (second || first)) {
      check(await pc.modifyPcbName(uuid, title) && await pr.waitForReady(project, 5000), 'rename failed');
      check((await pc.getPcbInfo(uuid))?.name === title, 'rename mismatch: ' + title);
      return { title, uuid };
    }
    check(q.name === title, 'slot binding changed: ' + title);
  }
  if (step === 'create' || step === 'copy') {
    check(count === (step === 'create' ? 1 : 2), 'unexpected slot count');
    await visit(base);
    const uuid = step === 'create' ? await pc.createPcb() : await pc.copyPcb(base.uuid);
    check(uuid && !initial.some(q => q.uuid === uuid) && await pr.waitForReady(project, 5000), 'slot unavailable');
    const q = await pc.getPcbInfo(uuid);
    check(q?.uuid === uuid && q.parentProjectUuid === project && !q.parentBoardName, 'slot is not detached');
    return { uuid, title: q.name };
  }
  check(step === 'race' && count === 3, 'missing slots');
  await focus(second);
  const initialB = await read(second, base.x);
  const initialA = await seed(first);
  await visit(base);

  const events = [], listener = 'pi-' + name;
  // Phase deltas are observations, not proof of event provenance.
  const counts = {};
  async function patch(line, x, phase) {
    await visit(line);
    const group = await doc.beginCommandGroup(phase);
    check(group?.groupId, 'no command group');
    let committing = false;
    try {
      await guard(line.uuid);
      await lines.modify(line.id, { endX: x });
      await read(line.uuid, x, line.id);
      committing = true;
      check(await doc.commitCommandGroup(group.groupId), 'commit failed');
    } finally {
      if (!committing) {
        await guard(line.uuid);
        check(await doc.rollbackCommandGroup(group.groupId), 'rollback failed');
      }
    }
    const updated = await read(line.uuid, x, line.id);
    counts[phase] = events.length;
    return updated;
  }
  eda.pcb_Event.addPrimitiveEventListener(listener, 'all', (type, items) => {
    events.push({ type, size: items?.length ?? null, fields: Object.keys(items?.[0] ?? {}) });
  }, false);
  try {
    const a = await patch(initialA, 450, 'A');
    const b = await patch(initialB, 490, 'B');
    await visit(a);
    check(await doc.undoLastCommandGroup(), 'undo A failed');
    await read(first, initialA.x, a.id);
    await visit(b);
    await visit(base);
    counts.undoA = events.length;
    await visit(initialA);
    check(await doc.redoLastCommandGroup(), 'redo A failed');
    await read(first, a.x, a.id);
    counts.redoA = events.length;
    check(await doc.save(), 'save A failed');
    const winner = await visit(b);
    check(await doc.save(), 'save B failed');
    // Transfer only the measured endX, using the destination's own primitive ID.
    const main = await patch(base, winner.x, 'promote');
    check(await doc.save(), 'save main failed');
    const expected = { main, a, b, board };
    await verify(expected);
    return { expected, timings, counts, events, copiedIdRetained: base.id === b.id };
  } finally {
    eda.pcb_Event.removeEventListener(listener);
  }
}

// Narrow disk witness for the single-line fixture, not a general .epcb2 parser.
export function fixtureMatches(index, text, { uuid, title }, line) {
  const entry = index.profile?.pcbs?.[uuid];
  if (entry?.title !== title || entry.uuid !== uuid) return false;
  const records = text.trim().split(/\r?\n/).map(row => {
    const split = row.indexOf('||');
    if (split < 0) throw new SyntaxError('incomplete fixture');
    return [JSON.parse(row.slice(0, split)), JSON.parse(row.slice(split + 2).replace(/\|$/, ''))];
  });
  const [head, data] = records[0];
  const meta = records.find(([h]) => h.type === 'META')?.[1];
  if (head.type !== 'DOCHEAD' || data.uuid !== uuid || data.docType !== 'PCB' ||
      meta?.title !== title || meta.board !== entry.board) return false;
  if (!line) return true;
  const traces = records.filter(([h]) => h.type === 'LINE');
  return traces.length === 1 && traces[0][0].id === line.id && traces[0][1].endX === line.x;
}
