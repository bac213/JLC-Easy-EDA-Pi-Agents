import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

type JsonObject = Record<string, unknown>;
type Drawing = { uuid: string; title: string; relPath: string; exists: boolean };
type Sheet = Drawing & { order: number };
type Schematic = { uuid: string; name: string; sheets: Sheet[] };
type Board = { uuid: string; title: string; zIndex: number; schematics: Schematic[]; pcbs: Drawing[] };
type ProjectDoc = {
  relPath: string;
  name: string;
  kind: 'plan' | 'circuit' | 'markdown' | 'yaml';
  size: number;
  updatedAt: string;
};

export interface Eprj3ProjectTree {
  isEprj3: boolean;
  projectName: string;
  indexRelPath: string | null;
  boards: Board[];
  orphanSchematics: Schematic[];
  orphanPcbs: Drawing[];
  panels: Drawing[];
  docs: ProjectDoc[];
}

type Category = 'component' | 'routing' | 'net' | 'copper' | 'board' | 'annotation' | 'other';

export interface EdaSemanticChange {
  id: string;
  changeType: 'added' | 'removed' | 'moved' | 'modified';
  category: Category;
  primitiveType: string;
  designator?: string;
  net?: string;
  layer?: string | number;
  summary: string;
  delta?: { dx?: number; dy?: number; dRot?: number };
}

export interface EdaFileDiffResult {
  relPath: string;
  kind: 'eda-semantic' | 'text';
  summary: {
    added: number;
    removed: number;
    moved: number;
    modified: number;
    unchanged: number;
    noiseFilteredCount: number;
    byCategory: Record<Category, number>;
  };
  changes: EdaSemanticChange[];
  textDiff?: { addedLines: number; removedLines: number; unified: string };
}

const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const nonempty = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim().length > 0);

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function profileEntries(value: unknown) {
  return Object.entries(object(value) ?? (Array.isArray(value) ? value : {})).flatMap(([key, item]) => {
    const data = object(item);
    return data ? [{ uuid: nonempty(data.uuid, key)!, data, zIndex: number(data.zIndex) ?? 0 }] : [];
  });
}

async function readDirectory(dir: string) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

const ignoredDirs = new Set(['.git', 'node_modules', '.tmp']);

function docKind(relPath: string): ProjectDoc['kind'] {
  const lower = relPath.toLowerCase();
  if (/^\.eda-agent\/plan\.ya?ml$/.test(lower)) return 'plan';
  if (/^\.eda-agent\/modules\/[^/]+\/circuit\.ya?ml$/.test(lower)) return 'circuit';
  return lower.endsWith('.md') ? 'markdown' : 'yaml';
}

function safeFileName(value: string): boolean {
  return value !== '.' && value !== '..' && !/[\/\\:\x00-\x1f]/.test(value);
}

function drawingNode(uuid: string, title: string, dir: string, extension: string): Drawing {
  const stem = safeFileName(title) ? title : safeFileName(uuid) ? uuid : 'unnamed';
  return { uuid, title, relPath: `${dir}/${stem}${extension}`, exists: false };
}

interface DiskDocMeta {
  relPath: string;
  uuid: string | null;
  docType: string;
  deleted: boolean;
}

const TREE_MAIN_DOC_TYPES = new Set(['PCB', 'SCH_PAGE', 'SCH', 'PANEL']);

async function inspectDiskDocMeta(absPath: string, relPath: string): Promise<DiskDocMeta> {
  const text = await fs.readFile(absPath, 'utf8').catch(() => '');
  let curDocType = '';
  let mainUuid: string | null = null;
  let mainDocType = '';
  let inMainDoc = false;
  let deleted = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const isHead = line.includes('"DOCHEAD"');
    const isDel = line.includes('"DELETE_DOC"');
    if (!isHead && !isDel) continue;
    const sep = line.indexOf('||');
    if (sep < 0) continue;
    try {
      const outer = object(JSON.parse(line.slice(0, sep)));
      let innerRaw = line.slice(sep + 2).trim();
      if (innerRaw.endsWith('|')) innerRaw = innerRaw.slice(0, -1);
      const inner = object(JSON.parse(innerRaw));
      if (!outer || !inner) continue;
      if (outer.type === 'DOCHEAD') {
        curDocType = String(inner.docType ?? '').toUpperCase();
        if (TREE_MAIN_DOC_TYPES.has(curDocType)) {
          mainDocType = curDocType;
          mainUuid = nonempty(inner.uuid) ?? mainUuid;
          inMainDoc = true;
          deleted = false;
        } else {
          inMainDoc = false;
        }
      } else if (outer.type === 'DELETE_DOC' && inMainDoc) {
        if (typeof inner.isDelete === 'boolean') deleted = inner.isDelete;
      }
    } catch {
      /* ignore malformed lines */
    }
  }
  return { relPath, uuid: mainUuid, docType: mainDocType, deleted };
}

function matchDrawings(
  nodes: Drawing[],
  files: string[],
  filesByUuid: Map<string, string>,
): string[] {
  const available = new Set(files);
  const matches = (node: Drawing, candidate: string | undefined, adoptStem = false) => {
    if (!candidate) return;
    node.relPath = candidate;
    node.exists = true;
    if (adoptStem) {
      const stem = path.posix.basename(candidate, path.posix.extname(candidate));
      if (stem) node.title = stem;
    }
    available.delete(candidate);
  };
  // Pass 0: authoritative DOCHEAD uuid match (handles duplicate titles like PCB2 vs PCB2_1).
  for (const node of nodes) {
    const byUuid = filesByUuid.get(node.uuid);
    if (byUuid && available.has(byUuid)) matches(node, byUuid, true);
  }
  // Reserve full path matches before falling back to basenames shared by multiple schematics.
  for (const node of nodes.filter(node => !node.exists)) {
    matches(node, available.has(node.relPath) ? node.relPath : undefined);
  }
  for (const node of nodes.filter(node => !node.exists)) {
    matches(node, [...available].find(file => file.toLowerCase() === node.relPath.toLowerCase()));
  }
  for (const node of nodes.filter(node => !node.exists)) {
    const name = path.posix.basename(node.relPath).toLowerCase();
    matches(node, [...available].find(file => path.posix.basename(file).toLowerCase() === name));
  }
  return [...available];
}

export async function readEprj3Tree(projectDir: string): Promise<Eprj3ProjectTree> {
  const rootEntries = await readDirectory(projectDir);
  const indexRelPath = rootEntries.find(entry => entry.isFile() && /\.eprj3$/i.test(entry.name))?.name ?? null;
  const tree: Eprj3ProjectTree = {
    isEprj3: indexRelPath !== null,
    projectName: path.basename(projectDir),
    indexRelPath,
    boards: [],
    orphanSchematics: [],
    orphanPcbs: [],
    panels: [],
    docs: [],
  };
  if (!indexRelPath) return tree;

  const bytes = await fs.readFile(path.join(projectDir, indexRelPath));
  let indexText: string;
  try {
    indexText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    indexText = new TextDecoder('gbk').decode(bytes);
  }
  const index = object(JSON.parse(indexText));
  const profile = object(index?.profile);
  tree.projectName = nonempty(index?.name) ?? path.basename(indexRelPath, path.extname(indexRelPath));
  tree.boards = profileEntries(profile?.boards).sort((a, b) => a.zIndex - b.zIndex)
    .map(({ uuid, data, zIndex }) => ({ uuid, title: nonempty(data.title, data.name) ?? uuid, zIndex, schematics: [], pcbs: [] }));
  const boards = new Map(tree.boards.map(board => [board.uuid, board]));
  const schematics = new Map<string, Schematic>();
  for (const { uuid, data } of profileEntries(profile?.schematics)) {
    const schematic = { uuid, name: nonempty(data.name, data.title) ?? uuid, sheets: [] };
    schematics.set(uuid, schematic);
    const board = boards.get(nonempty(data.board, data.board_uuid) ?? '');
    (board?.schematics ?? tree.orphanSchematics).push(schematic);
  }
  const sheets: Sheet[] = [];
  for (const { uuid, data } of profileEntries(profile?.sheets).sort((a, b) => a.zIndex - b.zIndex)) {
    const schematicUuid = nonempty(data.schematic_uuid, data.schematicUuid, data.schematic) ?? `sheet:${uuid}`;
    let schematic = schematics.get(schematicUuid);
    if (!schematic) {
      schematic = { uuid: schematicUuid, name: nonempty(data.schematicName) ?? schematicUuid, sheets: [] };
      schematics.set(schematicUuid, schematic);
      tree.orphanSchematics.push(schematic);
    }
    const title = nonempty(data.title, data.name) ?? uuid;
    const dir = safeFileName(schematic.name) ? `sch/${schematic.name}` : 'sch';
    const sheet = { ...drawingNode(uuid, title, dir, '.esch2'), order: schematic.sheets.length + 1 };
    schematic.sheets.push(sheet);
    sheets.push(sheet);
  }
  const pcbs: Drawing[] = [];
  for (const { uuid, data } of profileEntries(profile?.pcbs)) {
    const pcb = drawingNode(uuid, nonempty(data.title, data.name) ?? uuid, 'pcb', '.epcb2');
    const board = boards.get(nonempty(data.board, data.board_uuid) ?? '');
    (board?.pcbs ?? tree.orphanPcbs).push(pcb);
    pcbs.push(pcb);
  }
  tree.panels = profileEntries(profile?.panels)
    .map(({ uuid, data }) => drawingNode(uuid, nonempty(data.title, data.name) ?? uuid, 'panel', '.epan2'));

  const disk = { sch: [] as string[], ecfg: [] as string[], pcb: [] as string[], panel: [] as string[] };
  async function scan(dir: string, entries: Awaited<ReturnType<typeof readDirectory>>) {
    for (const entry of entries) {
      const relPath = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !ignoredDirs.has(entry.name.toLowerCase())) {
        await scan(relPath, await readDirectory(path.join(projectDir, relPath)));
      } else if (entry.isFile()) {
        if (/^sch\/.*\.esch2$/i.test(relPath)) disk.sch.push(relPath);
        if (/^sch\/.*\.ecfg$/i.test(relPath)) disk.ecfg.push(relPath);
        if (/^pcb\/.*\.epcb2$/i.test(relPath)) disk.pcb.push(relPath);
        if (/^panel\/.*\.epan2$/i.test(relPath)) disk.panel.push(relPath);
        if (/\.(md|ya?ml)$/i.test(relPath)) {
          const stat = await fs.lstat(path.join(projectDir, relPath)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
          });
          if (stat?.isFile()) {
            tree.docs.push({ relPath, name: entry.name, kind: docKind(relPath), size: stat.size, updatedAt: stat.mtime.toISOString() });
          }
        }
      }
    }
  }
  await scan('', rootEntries);

  const inspectGroup = async (files: string[]) =>
    Promise.all(files.map(relPath => inspectDiskDocMeta(path.join(projectDir, relPath), relPath)));
  const [schMeta, ecfgMeta, pcbMeta, panelMeta] = await Promise.all([
    inspectGroup(disk.sch),
    inspectGroup(disk.ecfg),
    inspectGroup(disk.pcb),
    inspectGroup(disk.panel),
  ]);

  const deletedUuids = new Set<string>();
  const registerMeta = (items: DiskDocMeta[]) => {
    const activeFiles: string[] = [];
    const byUuid = new Map<string, string>();
    for (const item of items) {
      if (item.deleted) {
        if (item.uuid) deletedUuids.add(item.uuid);
        continue;
      }
      activeFiles.push(item.relPath);
      if (item.uuid && !byUuid.has(item.uuid)) byUuid.set(item.uuid, item.relPath);
    }
    return { activeFiles, byUuid };
  };

  for (const item of ecfgMeta) {
    if (item.deleted && item.uuid) deletedUuids.add(item.uuid);
  }
  const activeSch = registerMeta(schMeta);
  const activePcb = registerMeta(pcbMeta);
  const activePanel = registerMeta(panelMeta);

  // Drop soft-deleted documents (DELETE_DOC: { isDelete: true }) before matching files.
  const pruneSchematics = (list: Schematic[]) =>
    list.filter(sch => {
      if (deletedUuids.has(sch.uuid)) return false;
      const hadSheets = sch.sheets.length > 0;
      sch.sheets = sch.sheets.filter(s => !deletedUuids.has(s.uuid));
      sch.sheets.forEach((s, i) => { s.order = i + 1; });
      return !(hadSheets && sch.sheets.length === 0);
    });

  tree.orphanSchematics = pruneSchematics(tree.orphanSchematics);
  tree.orphanPcbs = tree.orphanPcbs.filter(p => !deletedUuids.has(p.uuid));
  tree.panels = tree.panels.filter(p => !deletedUuids.has(p.uuid));
  tree.boards = tree.boards.filter(board => {
    const hadChildren = board.schematics.length > 0 || board.pcbs.length > 0;
    board.schematics = pruneSchematics(board.schematics);
    board.pcbs = board.pcbs.filter(p => !deletedUuids.has(p.uuid));
    return !(hadChildren && board.schematics.length === 0 && board.pcbs.length === 0);
  });

  const liveSheets = [
    ...tree.boards.flatMap(b => b.schematics.flatMap(s => s.sheets)),
    ...tree.orphanSchematics.flatMap(s => s.sheets),
  ];
  const livePcbs = [
    ...tree.boards.flatMap(b => b.pcbs),
    ...tree.orphanPcbs,
  ];

  const extraSchematics = new Map<string, Schematic>();
  for (const relPath of matchDrawings(liveSheets, activeSch.activeFiles, activeSch.byUuid)) {
    const dir = path.posix.dirname(relPath);
    const title = path.posix.basename(relPath, path.posix.extname(relPath));
    const name = dir.toLowerCase() === 'sch' ? title : path.posix.basename(dir);
    const group = dir.toLowerCase() === 'sch' ? relPath : dir;
    let schematic = extraSchematics.get(group);
    if (!schematic) {
      schematic = { uuid: `disk-schematic:${group}`, name, sheets: [] };
      extraSchematics.set(group, schematic);
      tree.orphanSchematics.push(schematic);
    }
    schematic.sheets.push({ uuid: `disk:${relPath}`, title, order: schematic.sheets.length + 1, relPath, exists: true });
  }
  for (const relPath of matchDrawings(livePcbs, activePcb.activeFiles, activePcb.byUuid)) {
    const title = path.posix.basename(relPath, path.posix.extname(relPath));
    tree.orphanPcbs.push({ uuid: `disk:${relPath}`, title, relPath, exists: true });
  }
  matchDrawings(tree.panels, activePanel.activeFiles, activePanel.byUuid);
  return tree;
}

const noiseFields = new Set(['ticket', 'updateTime', 'version', 'client', 'editVersion', 'updated_at', 'created_at']);
const mainDocTypes = new Set(['', 'SCH_PAGE', 'PCB', 'PANEL']);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const fields = object(value);
  if (!fields) return JSON.stringify(value);
  return `{${Object.keys(fields).sort().filter(key => !noiseFields.has(key))
    .map(key => `${JSON.stringify(key)}:${canonical(fields[key])}`).join(',')}}`;
}

type SourceRecord = {
  type: string;
  id?: string;
  idParts?: unknown[];
  outer: JsonObject;
  inner: JsonObject;
  raw: string;
};

type SourceDocument = { docType: string; uuid: string; records: SourceRecord[] };

function asId(value: unknown): string | undefined {
  return typeof value === 'number' ? String(value) : nonempty(value);
}

function parseRecord(raw: string): SourceRecord | undefined {
  const line = raw.trim();
  if (!line.startsWith('{')) return undefined;
  const end = line.endsWith('|') ? -1 : undefined;
  for (const separator of line.matchAll(/\|\|/g)) {
    try {
      const outer = object(JSON.parse(line.slice(0, separator.index)));
      const type = nonempty(outer?.type)?.toUpperCase();
      if (!outer || !type) return undefined;
      const inner = object(JSON.parse(line.slice(separator.index + 2, end)));
      if (!inner) return undefined;
      let rawId = outer.id ?? inner.id ?? inner.uuid;
      if (typeof rawId === 'string' && rawId.startsWith('[')) {
        try {
          const decoded: unknown = JSON.parse(rawId);
          if (Array.isArray(decoded)) rawId = decoded;
        } catch { /* Keep non-JSON string IDs verbatim. */ }
      }
      const idParts = Array.isArray(rawId) ? rawId : undefined;
      const id = idParts ? JSON.stringify(idParts) : asId(rawId);
      return { type, id, idParts, outer, inner, raw };
    } catch { /* Skip malformed records. The separator can also appear within a JSON string. */ }
  }
  return undefined;
}

export function parseEdaSourceRecords(text: string): SourceDocument[] {
  const documents: SourceDocument[] = [];
  let current: SourceDocument | undefined;
  for (const line of text.split(/\r?\n/)) {
    const record = parseRecord(line);
    if (!record) continue;
    if (!current || record.type === 'DOCHEAD') {
      const docType = record.type === 'DOCHEAD'
        ? nonempty(record.inner.docType, record.outer.docType)?.toUpperCase() ?? '' : '';
      const uuid = record.type === 'DOCHEAD' ? nonempty(record.inner.uuid, record.id) ?? '' : '';
      current = { docType, uuid, records: [] };
      documents.push(current);
    }
    current.records.push(record);
  }
  return documents;
}

type Comparable = { key: string; canonical: string };
type NormalizedRecord = Comparable & { record: SourceRecord };
type Primitive = Comparable & {
  type: string;
  id: string;
  designator?: string;
  model?: string;
  value?: string;
  net?: string;
  layer?: string | number;
  x?: number;
  y?: number;
  rotation?: number;
};

function grouped<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const groupKey = key(item);
    const group = result.get(groupKey);
    if (group) group.push(item);
    else result.set(groupKey, [item]);
  }
  return result;
}

type Attribute = { parent?: string; name?: string; value?: string };

function attribute(record: SourceRecord): Attribute {
  const data = record.inner;
  return {
    parent: asId(data.parentId) ?? asId(record.outer.parentId) ?? record.id,
    name: nonempty(data.key, data.name, record.outer.key)?.toLowerCase(),
    value: asId(data.value),
  };
}

function modelName(value: string | undefined): string | undefined {
  if (!value?.startsWith('{')) return value;
  try {
    return nonempty(object(JSON.parse(value))?.name) ?? value;
  } catch {
    return value;
  }
}

const directNet = (record: SourceRecord) => nonempty(record.inner.netName, record.inner.net, record.inner.padNet,
  record.outer.netName, record.outer.net, record.type === 'NET' ? record.idParts?.[1] : undefined,
  ['NET', 'NETLABEL', 'PORT'].includes(record.type)
    ? nonempty(record.inner.name, record.inner.label, record.inner.text) : undefined);
const netAttributeNames = new Set(['net', 'net name', 'global net name']);
const netParentTypes = new Set(['WIRE', 'LINE', 'TRACK', 'ARC', 'VIA', 'BUS', 'NET', 'NETLABEL', 'PORT']);

function normalizeDocument(doc: SourceDocument, records: NormalizedRecord[], primitives: Primitive[]) {
  const docKey = JSON.stringify([doc.docType, doc.uuid]);
  const normalized = doc.records.map(record => {
    const attr = record.type === 'ATTR' && !record.id ? attribute(record) : undefined;
    const fallback = attr ? JSON.stringify([attr.parent, attr.name]) : '';
    return {
      key: JSON.stringify([docKey, record.type, record.id ?? fallback]),
      canonical: canonical([record.outer, record.inner]),
      record,
    };
  });
  for (const entry of normalized) records.push(entry);
  if (!mainDocTypes.has(doc.docType)) {
    const hash = createHash('sha256');
    for (const line of normalized.map(item => item.canonical).sort()) hash.update(line).update('\n');
    primitives.push({ key: docKey, canonical: hash.digest('hex'), type: doc.docType, id: doc.uuid || doc.docType });
    return;
  }

  const parents = new Map(normalized
    .filter(({ record }) => record.id && (record.type === 'COMPONENT' || netParentTypes.has(record.type)))
    .map(entry => [entry.record.id!, entry]));
  const attached = new Map<NormalizedRecord, Array<{ entry: NormalizedRecord; attr: Attribute }>>();
  const attachedEntries = new Set<NormalizedRecord>();
  for (const entry of normalized) {
    if (entry.record.type !== 'ATTR') continue;
    const attr = attribute(entry.record);
    const parent = attr.parent ? parents.get(attr.parent) : undefined;
    if (!parent || (parent.record.type !== 'COMPONENT' && !netAttributeNames.has(attr.name ?? ''))) continue;
    const attrs = attached.get(parent) ?? [];
    attrs.push({ entry, attr });
    attached.set(parent, attrs);
    attachedEntries.add(entry);
  }
  function netOf(entry: NormalizedRecord | undefined): string | undefined {
    if (!entry) return undefined;
    return directNet(entry.record) ?? attached.get(entry)
      ?.find(({ attr }) => attr.value && netAttributeNames.has(attr.name ?? ''))?.attr.value;
  }
  for (const entry of normalized) {
    if (attachedEntries.has(entry)) continue;
    const { record } = entry;
    const data = record.inner;
    const attrs = attached.get(entry) ?? [];
    const attrValue = (...names: string[]) => names.map(name => attrs.find(({ attr }) => attr.name === name)?.attr.value).find(Boolean);
    const embedded = object(data.attrs);
    const component = record.type === 'COMPONENT';
    const layer = data.layer ?? data.layerId ?? record.outer.layer ?? record.outer.layerId;
    primitives.push({
      key: entry.key,
      canonical: attrs.length ? JSON.stringify([entry.canonical, attrs.map(({ entry }) => entry.canonical).sort()]) : entry.canonical,
      type: record.type,
      id: record.id ?? `${record.type}:${doc.uuid || doc.docType}`,
      designator: component ? nonempty(attrValue('designator'), data.designator, data.Designator, embedded?.Designator) : undefined,
      model: component ? modelName(nonempty(
        attrValue('model', 'device name', 'manufacturer part', 'manufacturer part number', 'name'),
        data.model, embedded?.Model, embedded?.DeviceName, attrValue('device'),
      )) : undefined,
      value: component ? nonempty(attrValue('value', 'design value'), data.value, embedded?.Value) : undefined,
      net: netOf(entry) ?? netOf(parents.get(asId(data.lineGroup) ?? '')),
      layer: typeof layer === 'number' || typeof layer === 'string' ? layer : undefined,
      x: component ? number(data.x ?? record.outer.x) : undefined,
      y: component ? number(data.y ?? record.outer.y) : undefined,
      rotation: component ? number(data.rotation ?? data.angle ?? record.outer.rotation ?? record.outer.angle) ?? 0 : undefined,
    });
  }
}

function countNoise(base: NormalizedRecord[], head: NormalizedRecord[]): number {
  const compare = (record: NormalizedRecord) => JSON.stringify([record.key, record.canonical]);
  const before = grouped(base, compare);
  let count = 0;
  for (const [key, after] of grouped(head, compare)) {
    const old = before.get(key);
    if (!old) continue;
    const rawCounts = new Map([...grouped(old, item => item.record.raw)].map(([line, items]) => [line, items.length]));
    let exact = 0;
    for (const { record } of after) {
      const remaining = rawCounts.get(record.raw) ?? 0;
      if (remaining > 0) {
        rawCounts.set(record.raw, remaining - 1);
        exact++;
      }
    }
    count += Math.min(old.length, after.length) - exact;
  }
  return count;
}

const types: Record<string, [Category, string]> = {
  COMPONENT: ['component', '元件'],
  WIRE: ['routing', '走线'], LINE: ['routing', '走线'], TRACK: ['routing', '走线'],
  ARC: ['routing', '圆弧走线'], VIA: ['routing', '过孔'], BUS: ['routing', '总线'],
  BUSENTRY: ['routing', '总线入口'], JUNCTION: ['routing', '连接点'],
  NET: ['net', '网络'], NETLABEL: ['net', '网络标签'], PORT: ['net', '端口'], PAD_NET: ['net', '焊盘网络'],
  POUR: ['copper', '铺铜'], FILL: ['copper', '填充'], PAD: ['copper', '焊盘'],
  REGION: ['copper', '区域'], KEEPOUT: ['copper', '禁布区'],
  BOARD_OUTLINE: ['board', '板框'], CANVAS: ['board', '画布'], HOLE: ['board', '孔'],
  TEXT: ['annotation', '文本'], STRING: ['annotation', '文本'], RECT: ['annotation', '矩形'],
  POLY: ['annotation', '多边形'], CIRCLE: ['annotation', '圆'], ELLIPSE: ['annotation', '椭圆'],
  DOCHEAD: ['other', '文档信息'], SYMBOL: ['other', '内嵌符号库'], FOOTPRINT: ['other', '内嵌封装库'],
  FONT: ['other', '内嵌字体'], IMAGE: ['other', '内嵌图像'],
};

function difference(before: number | undefined, after: number | undefined): number | undefined {
  return before === undefined || after === undefined ? undefined : Number((after - before).toPrecision(12));
}

const signed = (value: number) => value > 0 ? `+${value}` : String(value);

function change(before: Primitive | undefined, after: Primitive | undefined): EdaSemanticChange {
  const primitive = (after ?? before)!;
  const { type, id, designator, net, layer } = primitive;
  const [category, label] = Object.hasOwn(types, type) ? types[type] : ['other' as const, type];
  const common = { id, category, primitiveType: type, designator, net, layer };
  if (type === 'COMPONENT' && before && after) {
    const dx = difference(before.x, after.x);
    const dy = difference(before.y, after.y);
    const dRot = difference(before.rotation, after.rotation);
    if (dx || dy || dRot) {
      const offsets = [dx === undefined ? '' : `dx ${signed(dx)}`, dy === undefined ? '' : `dy ${signed(dy)}`]
        .filter(Boolean).join(', ');
      const details = [offsets && `${offsets} mil`, dRot && `旋转 ${signed(dRot)}°`].filter(Boolean).join(', ');
      return { ...common, changeType: 'moved', summary: `${designator ?? id} 移动 (${details})`, delta: { dx, dy, dRot } };
    }
  }
  const changeType = !before ? 'added' : !after ? 'removed' : 'modified';
  const verb = changeType === 'added' ? '新增' : changeType === 'removed' ? '删除' : '修改';
  const name = type === 'COMPONENT' ? ` ${designator ?? id}`
    : net ? ` ${category === 'net' ? net : `[${net}]`}` : category === 'other' && id !== type ? ` ${id}` : '';
  const layerLabel = layer === undefined ? '' : ` (层 ${layer})`;
  const componentDetails = type === 'COMPONENT' && before && after
    ? [before.model !== after.model && after.model, before.value !== after.value && after.value].filter(Boolean).join(' / ')
    : '';
  return { ...common, changeType, summary: `${verb}${label}${name}${layerLabel}${componentDetails ? ` (${componentDetails})` : ''}` };
}

type LineEdit = { op: ' ' | '+' | '-'; line: string };

// Myers' shortest edit script, with a bounded trace for large rewrites.
function shortestEdits(base: string[], head: string[]): LineEdit[] | undefined {
  const budget = Math.min(base.length + head.length, 512);
  if (Math.abs(base.length - head.length) > budget) return undefined;
  const offset = budget + 1;
  const furthest = new Int32Array(2 * budget + 3);
  const trace: Int32Array[] = [];
  for (let depth = 0; depth <= budget; depth++) {
    trace.push(furthest.slice());
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      const index = offset + diagonal;
      const insert = diagonal === -depth || (diagonal !== depth && furthest[index - 1] < furthest[index + 1]);
      let x = insert ? furthest[index + 1] : furthest[index - 1] + 1;
      let y = x - diagonal;
      while (x < base.length && y < head.length && base[x] === head[y]) {
        x++;
        y++;
      }
      furthest[index] = x;
      if (x !== base.length || y !== head.length) continue;

      const edits: LineEdit[] = [];
      for (let d = depth; d >= 0; d--) {
        const previous = trace[d];
        const k = x - y;
        const i = offset + k;
        const fromInsert = k === -d || (k !== d && previous[i - 1] < previous[i + 1]);
        const previousK = fromInsert ? k + 1 : k - 1;
        const previousX = previous[offset + previousK];
        const previousY = previousX - previousK;
        while (x > previousX && y > previousY) {
          edits.push({ op: ' ', line: base[--x] });
          y--;
        }
        if (d > 0) edits.push(fromInsert ? { op: '+', line: head[--y] } : { op: '-', line: base[--x] });
      }
      return edits.reverse();
    }
  }
  return undefined;
}

function uniquePositions(lines: string[]): Map<string, number> {
  const positions = new Map<string, number>();
  lines.forEach((line, index) => positions.set(line, positions.has(line) ? -1 : index));
  return positions;
}

function* lineEdits(base: string[], head: string[], depth = 0): Generator<LineEdit> {
  let start = 0;
  let baseEnd = base.length;
  let headEnd = head.length;
  while (start < baseEnd && start < headEnd && base[start] === head[start]) {
    yield { op: ' ', line: base[start++] };
  }
  while (baseEnd > start && headEnd > start && base[baseEnd - 1] === head[headEnd - 1]) {
    baseEnd--;
    headEnd--;
  }
  const before = base.slice(start, baseEnd);
  const after = head.slice(start, headEnd);
  if (!before.length || !after.length) {
    for (const line of before) yield { op: '-', line };
    for (const line of after) yield { op: '+', line };
  } else {
    const shortest = shortestEdits(before, after);
    if (shortest) yield* shortest;
    else {
      // Split large edits at unique, ordered common lines so distant edits retain context.
      type Anchor = { x: number; y: number; prev?: Anchor };
      const tails: Anchor[] = [];
      if (depth < 8) {
        const afterPositions = uniquePositions(after);
        for (const [line, x] of uniquePositions(before)) {
          const y = afterPositions.get(line) ?? -1;
          if (x < 0 || y < 0) continue;
          let lo = 0;
          let hi = tails.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (tails[mid].y < y) lo = mid + 1;
            else hi = mid;
          }
          tails[lo] = { x, y, prev: tails[lo - 1] };
        }
      }
      const anchors: Anchor[] = [];
      for (let anchor = tails.at(-1); anchor; anchor = anchor.prev) anchors.push(anchor);
      let x = 0;
      let y = 0;
      for (const anchor of anchors.reverse()) {
        yield* lineEdits(before.slice(x, anchor.x), after.slice(y, anchor.y), depth + 1);
        yield { op: ' ', line: before[anchor.x] };
        x = anchor.x + 1;
        y = anchor.y + 1;
      }
      if (anchors.length) yield* lineEdits(before.slice(x), after.slice(y), depth + 1);
      else {
        for (const line of before) yield { op: '-', line };
        for (const line of after) yield { op: '+', line };
      }
    }
  }
  for (let index = baseEnd; index < base.length; index++) yield { op: ' ', line: base[index] };
}

function textDiff(base: string, head: string, relPath: string): NonNullable<EdaFileDiffResult['textDiff']> {
  if (base === head) return { addedLines: 0, removedLines: 0, unified: '' };
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits = [...lineEdits(lines(base), lines(head))];
  const windows: Array<{ start: number; end: number }> = [];
  let addedLines = 0;
  let removedLines = 0;
  edits.forEach(({ op }, index) => {
    if (op === ' ') return;
    if (op === '+') addedLines++;
    else removedLines++;
    const start = Math.max(0, index - 3);
    const end = Math.min(edits.length, index + 4);
    const last = windows.at(-1);
    if (last && start <= last.end) last.end = end;
    else if (windows.length < 400) windows.push({ start, end });
  });
  if (!windows.length) return { addedLines, removedLines, unified: '' };

  const filename = (side: string) => /[\x00-\x1f"\\]/.test(relPath) ? JSON.stringify(`${side}/${relPath}`) : `${side}/${relPath}`;
  const patch = [`--- ${filename('a')}`, `+++ ${filename('b')}`];
  let baseLine = 1;
  let headLine = 1;
  let index = 0;
  for (const { start, end } of windows) {
    while (index < start) {
      const { op } = edits[index++];
      if (op !== '+') baseLine++;
      if (op !== '-') headLine++;
    }
    let baseCount = 0;
    let headCount = 0;
    const body: string[] = [];
    while (index < end) {
      const { op, line } = edits[index];
      const terminated = line.endsWith('\n');
      if (patch.length + body.length + (terminated ? 2 : 3) > 400) break;
      body.push(op + (terminated ? line.slice(0, -1) : line));
      if (!terminated) body.push('\\ No newline at end of file');
      if (op !== '+') baseCount++;
      if (op !== '-') headCount++;
      index++;
    }
    if (body.length) {
      patch.push(`@@ -${baseLine - Number(!baseCount)},${baseCount} +${headLine - Number(!headCount)},${headCount} @@`);
      patch.push(...body);
      baseLine += baseCount;
      headLine += headCount;
    }
    if (index < end) break;
  }
  return { addedLines, removedLines, unified: patch.join('\n') };
}

export function computeEdaFileDiff(baseText: string, headText: string, relPath: string): EdaFileDiffResult {
  const summary: EdaFileDiffResult['summary'] = {
    added: 0, removed: 0, moved: 0, modified: 0, unchanged: 0, noiseFilteredCount: 0,
    byCategory: { component: 0, routing: 0, net: 0, copper: 0, board: 0, annotation: 0, other: 0 },
  };
  const changes: EdaSemanticChange[] = [];
  const asText = (): EdaFileDiffResult => ({
    relPath, kind: 'text', summary, changes, textDiff: textDiff(baseText, headText, relPath),
  });
  if (!/\.(esch2|epcb2|epan2)$/i.test(relPath)) return asText();
  const baseDocs = parseEdaSourceRecords(baseText);
  const headDocs = parseEdaSourceRecords(headText);
  if ((!baseDocs.length && baseText.trim()) || (!headDocs.length && headText.trim())) return asText();

  const baseRecords: NormalizedRecord[] = [];
  const headRecords: NormalizedRecord[] = [];
  const base: Primitive[] = [];
  const head: Primitive[] = [];
  const normalize = (docs: SourceDocument[], records: NormalizedRecord[], primitives: Primitive[]) => {
    for (const segments of grouped(docs, doc => JSON.stringify([doc.docType, doc.uuid])).values()) {
      const [doc] = segments;
      normalizeDocument({ ...doc, records: segments.flatMap(segment => segment.records) }, records, primitives);
    }
  };
  normalize(baseDocs, baseRecords, base);
  normalize(headDocs, headRecords, head);
  if (baseText !== headText) summary.noiseFilteredCount = countNoise(baseRecords, headRecords);
  const baseByKey = grouped(base, item => item.key);
  const headByKey = grouped(head, item => item.key);
  for (const key of new Set([...baseByKey.keys(), ...headByKey.keys()])) {
    const before = baseByKey.get(key) ?? [];
    const after = headByKey.get(key) ?? [];
    // Match equal records first, even when a compound ID is repeated or records are reordered.
    const afterByValue = grouped(after, item => item.canonical);
    const matched = new Set<Primitive>();
    const old = before.filter(item => {
      const match = afterByValue.get(item.canonical)?.pop();
      if (!match) return true;
      matched.add(match);
      summary.unchanged++;
      return false;
    });
    const next = after.filter(item => !matched.has(item));
    for (let index = 0; index < Math.max(old.length, next.length); index++) {
      const item = change(old[index], next[index]);
      changes.push(item);
      summary[item.changeType]++;
      summary.byCategory[item.category]++;
    }
  }
  return { relPath, kind: 'eda-semantic', summary, changes };
}
