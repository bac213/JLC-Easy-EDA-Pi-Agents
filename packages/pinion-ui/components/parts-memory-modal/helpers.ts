import type {
  DatasheetFactItem,
  LibraryScope,
  PartProjectUsage,
  PinEntry,
  TrustLevel,
  UnifiedPartItem,
} from "./types";

export const CATALOG_CATEGORY_PILLS: ReadonlyArray<{ id: string; zh: string; en: string }> = [
  { id: "", zh: "全部品类", en: "All" },
  { id: "ldo", zh: "LDO", en: "LDO" },
  { id: "dcdc", zh: "DC-DC", en: "DC-DC" },
  { id: "mcu", zh: "MCU", en: "MCU" },
  { id: "resistor", zh: "贴片电阻", en: "Resistors" },
  { id: "mlcc", zh: "MLCC", en: "MLCC" },
  { id: "inductor", zh: "电感", en: "Inductors" },
  { id: "bead", zh: "磁珠", en: "Beads" },
  { id: "mosfet", zh: "MOSFET", en: "MOSFET" },
  { id: "tvs", zh: "TVS/ESD", en: "TVS/ESD" },
  { id: "crystal", zh: "晶振/TCXO", en: "Crystal/XO" },
  { id: "clock", zh: "时钟/PLL", en: "Clock/PLL" },
];

export const SCOPE_PILLS: ReadonlyArray<{ id: LibraryScope; zh: string; en: string }> = [
  { id: "all", zh: "全部器件", en: "All Parts" },
  { id: "private", zh: "我的常用", en: "My Favorites" },
  { id: "pinned", zh: "置顶", en: "Pinned" },
  { id: "verified", zh: "已验证", en: "Verified" },
  { id: "candidate", zh: "待验", en: "Candidate" },
  { id: "blacklisted", zh: "已拉黑", en: "Blacklisted" },
];

export const TRUST_BADGES: Record<TrustLevel, { zh: string; en: string; cls: string }> = {
  pinned: { zh: "置顶", en: "Pinned", cls: "bg-accent/15 text-accent" },
  verified: { zh: "已验证", en: "Verified", cls: "bg-success/15 text-success" },
  candidate: { zh: "待验", en: "Candidate", cls: "bg-warning/15 text-warning" },
  catalog: { zh: "公有目录", en: "Catalog", cls: "bg-raised text-fg-subtle" },
};

export function normalizeTrustLevel(raw: unknown, fallback: TrustLevel = "catalog"): TrustLevel {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "pinned" || s === "verified" || s === "candidate" || s === "catalog") {
    return s;
  }
  return fallback;
}

export function asStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key) continue;
    out[key] = v == null ? "" : String(v);
  }
  return out;
}

export function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x ?? "").trim()).filter(Boolean);
}

export function asProjects(raw: unknown): PartProjectUsage[] {
  if (!Array.isArray(raw)) return [];
  const out: PartProjectUsage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    out.push({
      project: String(obj.project ?? ""),
      taskId: String(obj.taskId ?? ""),
      module: String(obj.module ?? ""),
      usedAt: Number(obj.usedAt ?? 0),
      refs: Array.isArray(obj.refs) ? obj.refs.map((r) => String(r)) : undefined,
    });
  }
  return out;
}

export function asDatasheetFacts(raw: unknown): DatasheetFactItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DatasheetFactItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    out.push({
      fact_id: String(obj.fact_id ?? `${obj.param_name ?? ""}-${obj.page_ref ?? ""}`),
      lcsc_id: String(obj.lcsc_id ?? ""),
      canonical_key: String(obj.canonical_key ?? ""),
      param_name: String(obj.param_name ?? ""),
      value_text: String(obj.value_text ?? ""),
      cond_text: typeof obj.cond_text === "string" ? obj.cond_text : undefined,
      caveat: typeof obj.caveat === "string" ? obj.caveat : undefined,
      page_ref: typeof obj.page_ref === "string" ? obj.page_ref : undefined,
      quote: typeof obj.quote === "string" ? obj.quote : undefined,
      verified_at: typeof obj.verified_at === "number" ? obj.verified_at : undefined,
    });
  }
  return out;
}

export function normalizePartItem(
  raw: Record<string, unknown>,
  sourceKind: "catalog" | "memory",
): UnifiedPartItem {
  const overlay =
    raw.memory_overlay && typeof raw.memory_overlay === "object" && !Array.isArray(raw.memory_overlay)
      ? (raw.memory_overlay as Record<string, unknown>)
      : null;

  const fallbackTrust: TrustLevel = sourceKind === "memory" ? "candidate" : "catalog";
  const trustLevel = normalizeTrustLevel(raw.trust_level ?? overlay?.trust_level, fallbackTrust);
  const blacklisted = Boolean(raw.blacklisted ?? overlay?.blacklisted ?? false);

  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const privateSummary =
    typeof raw.private_summary === "string"
      ? raw.private_summary
      : sourceKind === "memory"
        ? summary
        : typeof overlay?.summary === "string"
          ? overlay.summary
          : "";

  return {
    lcsc_id: String(raw.lcsc_id ?? ""),
    mpn: String(raw.mpn ?? raw.model ?? ""),
    brand: String(raw.brand ?? ""),
    catalog_code: String(raw.catalog_code ?? ""),
    catalog_name: String(raw.catalog_name ?? raw.category ?? ""),
    series_id: String(raw.series_id ?? ""),
    package: String(raw.package ?? raw.pkg ?? ""),
    value: String(raw.value ?? ""),
    library_type: String(raw.library_type ?? "unknown"),
    stock: typeof raw.stock === "number" ? raw.stock : null,
    unit_price: typeof raw.unit_price === "number" ? raw.unit_price : null,
    description: typeof raw.description === "string" ? raw.description : "",
    summary,
    private_summary: privateSummary,
    datasheet_url: typeof raw.datasheet_url === "string" ? raw.datasheet_url : "",
    params: asStringRecord(raw.params),
    trust_level: trustLevel,
    blacklisted,
    eda_device_uuid: String(raw.eda_device_uuid ?? overlay?.eda_device_uuid ?? ""),
    datasheet_path: String(raw.datasheet_path ?? overlay?.datasheet_path ?? ""),
    pins: asStringRecord(raw.pins ?? overlay?.pins),
    tags: asStringArray(raw.tags ?? overlay?.tags),
    notes: String(raw.notes ?? overlay?.notes ?? ""),
    projects: asProjects(raw.projects ?? overlay?.projects),
    use_count: Number(raw.use_count ?? overlay?.use_count ?? 0),
    last_used_at: Number(raw.last_used_at ?? 0),
    created_at: Number(raw.created_at ?? 0),
    updated_at: Number(raw.updated_at ?? 0),
    datasheet_facts: asDatasheetFacts(raw.datasheet_facts),
    pitfall_warning: typeof raw.pitfall_warning === "string" ? raw.pitfall_warning : "",
    hydrated: typeof raw.hydrated === "boolean" ? raw.hydrated : undefined,
    match_source: raw.match_source === "vector_fusion" ? "vector_fusion" : undefined,
    vector_score: typeof raw.vector_score === "number" ? raw.vector_score : undefined,
    rerank_score: typeof raw.rerank_score === "number" ? raw.rerank_score : undefined,
    score: typeof raw.score === "number" ? raw.score : undefined,
    match_sources: Array.isArray(raw.match_sources)
      ? raw.match_sources.map((s) => String(s))
      : undefined,
  };
}

export function mergePatchedPart(prev: UnifiedPartItem, patchedRaw: Record<string, unknown>): UnifiedPartItem {
  const next = normalizePartItem(patchedRaw, "memory");
  return {
    ...prev,
    mpn: next.mpn || prev.mpn,
    brand: next.brand || prev.brand,
    catalog_code: next.catalog_code || prev.catalog_code,
    catalog_name: next.catalog_name || prev.catalog_name,
    series_id: next.series_id || prev.series_id,
    package: next.package || prev.package,
    value: next.value || prev.value,
    library_type: next.library_type !== "unknown" ? next.library_type : prev.library_type,
    stock: next.stock !== null ? next.stock : prev.stock,
    unit_price: next.unit_price !== null ? next.unit_price : prev.unit_price,
    description: next.description || prev.description,
    datasheet_url: next.datasheet_url || prev.datasheet_url,
    params: Object.keys(prev.params).length > 0 ? prev.params : next.params,
    trust_level: normalizeTrustLevel(patchedRaw.trust_level, prev.trust_level),
    blacklisted:
      patchedRaw.blacklisted !== undefined ? Boolean(patchedRaw.blacklisted) : prev.blacklisted,
    eda_device_uuid:
      typeof patchedRaw.eda_device_uuid === "string"
        ? patchedRaw.eda_device_uuid
        : prev.eda_device_uuid,
    datasheet_path:
      typeof patchedRaw.datasheet_path === "string"
        ? patchedRaw.datasheet_path
        : prev.datasheet_path,
    pins: patchedRaw.pins !== undefined ? asStringRecord(patchedRaw.pins) : prev.pins,
    tags: patchedRaw.tags !== undefined ? asStringArray(patchedRaw.tags) : prev.tags,
    notes: typeof patchedRaw.notes === "string" ? patchedRaw.notes : prev.notes,
    private_summary:
      typeof patchedRaw.summary === "string"
        ? patchedRaw.summary
        : typeof patchedRaw.private_summary === "string"
          ? patchedRaw.private_summary
          : prev.private_summary,
    projects: patchedRaw.projects !== undefined ? asProjects(patchedRaw.projects) : prev.projects,
    use_count: typeof patchedRaw.use_count === "number" ? patchedRaw.use_count : prev.use_count,
    updated_at: typeof patchedRaw.updated_at === "number" ? patchedRaw.updated_at : Date.now(),
  };
}

export function matchesScope(part: UnifiedPartItem, scope: LibraryScope): boolean {
  if (scope === "blacklisted") return part.blacklisted;
  if (part.blacklisted) return false;
  if (scope === "all") return true;
  if (scope === "private") {
    return (
      part.trust_level === "pinned" ||
      part.trust_level === "verified" ||
      part.trust_level === "candidate"
    );
  }
  return part.trust_level === scope;
}

export function isPrivatePart(part: UnifiedPartItem): boolean {
  return part.blacklisted || part.trust_level !== "catalog";
}

export function sourceBadgeClass(source: string): string {
  const s = source.toUpperCase();
  if (s.includes("RERANK")) return "bg-accent/15 text-accent";
  if (s.includes("VEC")) return "bg-info/15 text-info";
  if (s.includes("MPN")) return "bg-primary/15 text-primary";
  return "bg-success/15 text-success";
}

export function sourceBadgeLabel(source: string, isZh: boolean): string {
  const s = source.toLowerCase();
  if (s === "rerank") return isZh ? "重排" : "RERANK";
  if (s === "series_vec") return isZh ? "系列向量" : "SER-VEC";
  if (s === "series_kw") return isZh ? "系列召回" : "SER-KW";
  if (s === "vector") return isZh ? "向量" : "VEC";
  if (s === "mpn") return isZh ? "型号" : "MPN";
  if (s === "fts") return "FTS";
  return source.toUpperCase();
}

export function pinsRecordToEntries(pins: Record<string, string>): PinEntry[] {
  return Object.entries(pins).map(([pin, name]) => ({ pin, name }));
}

export function pinsEntriesToRecord(entries: PinEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) {
    const k = e.pin.trim();
    const v = e.name.trim();
    if (!k) continue;
    out[k] = v;
  }
  return out;
}
