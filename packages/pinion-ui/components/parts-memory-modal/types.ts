export type TrustLevel = "catalog" | "candidate" | "verified" | "pinned";
export type LibraryScope = "all" | "private" | "pinned" | "verified" | "candidate" | "blacklisted";
export type PanelView = "library" | "modules" | "lessons" | "import";

export interface PartProjectUsage {
  project: string;
  taskId: string;
  module: string;
  usedAt: number;
  refs?: string[];
}

export interface DatasheetFactItem {
  fact_id: string;
  lcsc_id: string;
  canonical_key: string;
  param_name: string;
  value_text: string;
  cond_text?: string;
  caveat?: string;
  page_ref?: string;
  quote?: string;
  verified_at?: number;
}

export interface PinEntry {
  pin: string;
  name: string;
}

export interface UnifiedPartItem {
  lcsc_id: string;
  mpn: string;
  brand: string;
  catalog_code: string;
  catalog_name: string;
  series_id: string;
  package: string;
  value: string;
  library_type: string;
  stock: number | null;
  unit_price: number | null;
  description: string;
  summary: string;
  private_summary: string;
  datasheet_url: string;
  params: Record<string, string>;
  trust_level: TrustLevel;
  blacklisted: boolean;
  eda_device_uuid: string;
  datasheet_path: string;
  pins: Record<string, string>;
  tags: string[];
  notes: string;
  projects: PartProjectUsage[];
  use_count: number;
  last_used_at: number;
  created_at: number;
  updated_at: number;
  datasheet_facts: DatasheetFactItem[];
  pitfall_warning: string;
  hydrated?: boolean;
  match_source?: "vector_fusion";
  vector_score?: number;
  rerank_score?: number;
  score?: number;
  match_sources?: string[];
}

export interface LibraryStats {
  totalParts?: number;
  totalCatalogParts?: number;
  totalPrivateParts?: number;
  totalSeries?: number;
  totalModules?: number;
  totalLessons?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  seriesRefsCount?: number;
}

export interface CatalogRadarItem {
  lcsc_id: string;
  mpn: string;
  brand?: string;
  package?: string;
  library_type?: string;
  stock?: number;
  catalog_code?: string;
  catalog_name?: string;
  relation?: string;
  relation_label?: string;
  similarity?: number;
  diff_vs_anchor?: string[];
  hydrated?: boolean;
}

export interface SeriesMemberItem {
  lcsc_id: string;
  mpn: string;
  brand?: string;
  package?: string;
  library_type?: string;
  stock?: number;
  unit_price?: number;
  key_specs?: string[];
}

export interface RagMeta {
  spaceId?: string;
  reranked?: boolean;
  embeddingProvider?: string;
  rerankerProvider?: string;
  scope?: LibraryScope;
}
