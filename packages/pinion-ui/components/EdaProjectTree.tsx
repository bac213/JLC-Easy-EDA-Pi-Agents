"use client";

import { useState } from "react";
import {
  ChevronDown,
  CircuitBoard,
  FileCode2,
  FileText,
  Folder,
  Layers,
  PanelsTopLeft,
  TriangleAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  docBadge,
  groupDocs,
  sheetLabel,
  type Eprj3Board,
  type Eprj3Doc,
  type Eprj3DocKind,
  type Eprj3Pcb,
  type Eprj3Schematic,
  type Eprj3Tree,
} from "@/lib/eda/eprj3";
import { useI18n } from "./I18nProvider";

/**
 * EasyEDA Pro style project tree for the file rail (M2-A).
 *
 * Same mental model as the desktop client: project → board → schematic →
 * numbered sheets, plus PCBs, panels, standalone schematics/PCBs and the
 * markdown / YAML documents the agent writes. Clicking a drawing loads it into
 * the offline viewer; clicking a document opens it in the preview surface.
 */

export type EdaSelectionKind = "drawing" | "doc";

export interface EdaTreeSelection {
  kind: EdaSelectionKind;
  relPath: string;
  title: string;
}

const DOC_TONE: Record<Eprj3DocKind, string> = {
  plan: "bg-info/15 text-info",
  circuit: "bg-accent/15 text-accent",
  markdown: "bg-raised text-fg-muted",
  yaml: "bg-warning/15 text-warning-soft",
};

function Indent({ depth }: { depth: number }) {
  return <span aria-hidden className="shrink-0" style={{ width: depth * 10 }} />;
}

function Row({
  depth,
  active,
  disabled,
  onClick,
  title,
  testPath,
  testKind,
  leading,
  label,
  badge,
  trailing,
}: {
  depth: number;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  title?: string;
  testPath?: string;
  testKind?: string;
  leading: React.ReactNode;
  label: string;
  badge?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  const className = cn(
    "flex w-full items-center gap-1.5 py-1 pr-2 text-left text-[12px] transition",
    active ? "bg-active text-fg" : "text-fg-secondary",
    !active && onClick && "hover:bg-raised/60 hover:text-fg",
    disabled && "cursor-not-allowed text-fg-faint hover:bg-transparent",
  );
  const body = (
    <>
      <Indent depth={depth} />
      {leading}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {badge}
      {trailing}
    </>
  );

  if (!onClick) return <div className={className}>{body}</div>;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      data-path={testPath}
      data-kind={testKind}
      data-active={active ? "true" : undefined}
      className={className}
    >
      {body}
    </button>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wide text-fg-faint">
      {children}
    </div>
  );
}

export function EdaProjectTree({
  tree,
  selected,
  onOpenDrawing,
  onOpenDoc,
  className,
}: {
  tree: Eprj3Tree;
  selected: EdaTreeSelection | null;
  onOpenDrawing: (relPath: string, title: string) => void;
  onOpenDoc: (doc: Eprj3Doc) => void;
  className?: string;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const isOpen = (id: string) => !collapsed.has(id);

  const boards = [...tree.boards].sort((a, b) => a.zIndex - b.zIndex);

  const schematicNode = (schematic: Eprj3Schematic, depth: number) => {
    const id = `sch:${schematic.uuid}`;
    const open = isOpen(id);
    return (
      <div key={id}>
        <Row
          depth={depth}
          onClick={() => toggle(id)}
          title={schematic.name}
          testPath={`schematic:${schematic.name}`}
          testKind="eda-schematic"
          leading={
            <>
              <ChevronDown
                size={11}
                className={cn(
                  "shrink-0 text-fg-faint transition",
                  !open && "-rotate-90",
                )}
              />
              <FileCode2 size={12} className="shrink-0 text-info" />
            </>
          }
          label={schematic.name}
          trailing={
            <span className="shrink-0 font-mono text-[10px] text-fg-faint">
              {schematic.sheets.length}
            </span>
          }
        />
        {open &&
          schematic.sheets.map((sheet) => (
            <Row
              key={sheet.uuid}
              depth={depth + 1}
              active={selected?.relPath === sheet.relPath}
              disabled={!sheet.exists || !sheet.relPath}
              onClick={() => onOpenDrawing(sheet.relPath, sheetLabel(sheet))}
              testPath={sheet.relPath}
              testKind="eda-sheet"
              title={sheet.relPath || sheetLabel(sheet)}
              leading={
                <>
                  <span className="w-[11px] shrink-0" />
                  <span
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      sheet.exists ? "bg-info/70" : "bg-danger/70",
                    )}
                  />
                </>
              }
              label={sheetLabel(sheet)}
              trailing={
                !sheet.exists ? (
                  <TriangleAlert size={11} className="shrink-0 text-danger-soft" />
                ) : undefined
              }
            />
          ))}
      </div>
    );
  };

  const pcbNode = (pcb: Eprj3Pcb, depth: number, kind: "pcb" | "panel") => (
    <Row
      key={`${kind}:${pcb.uuid}`}
      depth={depth}
      active={selected?.relPath === pcb.relPath}
      disabled={!pcb.exists || !pcb.relPath}
      onClick={() => onOpenDrawing(pcb.relPath, pcb.title)}
      testPath={pcb.relPath}
      testKind={kind === "panel" ? "eda-panel" : "eda-pcb"}
      title={pcb.relPath || pcb.title}
      leading={
        <>
          <span className="w-[11px] shrink-0" />
          {kind === "panel" ? (
            <PanelsTopLeft size={12} className="shrink-0 text-warning" />
          ) : (
            <CircuitBoard size={12} className="shrink-0 text-success" />
          )}
        </>
      }
      label={pcb.title}
      trailing={
        !pcb.exists ? (
          <TriangleAlert size={11} className="shrink-0 text-danger-soft" />
        ) : undefined
      }
    />
  );

  const docRow = (doc: Eprj3Doc, depth: number) => (
    <Row
      key={doc.relPath}
      depth={depth}
      active={selected?.relPath === doc.relPath}
      onClick={() => onOpenDoc(doc)}
      testPath={doc.relPath}
      testKind="eda-doc"
      title={doc.relPath}
      leading={
        <>
          <span className="w-[11px] shrink-0" />
          <FileText size={12} className="shrink-0 text-fg-subtle" />
        </>
      }
      label={doc.name}
      badge={
        <span
          className={cn(
            "shrink-0 rounded px-1 py-px text-[9.5px] font-semibold uppercase tracking-wide",
            DOC_TONE[doc.kind],
          )}
        >
          {docBadge(doc.kind)}
        </span>
      }
    />
  );

  return (
    <div className={cn("min-h-0 select-none", className)} data-testid="eda-project-tree">
      <Row
        depth={0}
        testKind="eda-project"
        leading={<Folder size={13} className="shrink-0 text-accent" />}
        label={tree.projectName ?? t("eda.tree.project")}
        title={tree.indexRelPath ?? tree.projectName ?? t("eda.tree.project")}
        onClick={() => {}}
      />

      {boards.map((board: Eprj3Board) => {
        const id = `board:${board.uuid}`;
        const open = isOpen(id);
        return (
          <div key={id}>
            <Row
              depth={1}
              onClick={() => toggle(id)}
              testPath={`board:${board.title}`}
              testKind="eda-board"
              leading={
                <>
                  <ChevronDown
                    size={11}
                    className={cn("shrink-0 text-fg-faint transition", !open && "-rotate-90")}
                  />
                  <Layers size={12} className="shrink-0 text-success" />
                </>
              }
              label={board.title}
              trailing={
                <span className="shrink-0 font-mono text-[10px] text-fg-faint">
                  {board.schematics.length + board.pcbs.length}
                </span>
              }
            />
            {open && (
              <>
                {board.schematics.map((s) => schematicNode(s, 2))}
                {board.pcbs.map((p) => pcbNode(p, 2, "pcb"))}
              </>
            )}
          </div>
        );
      })}

      {tree.orphanSchematics.length > 0 && (
        <>
          <SectionLabel>{t("eda.tree.orphanSch")}</SectionLabel>
          {tree.orphanSchematics.map((s) => schematicNode(s, 1))}
        </>
      )}

      {tree.orphanPcbs.length > 0 && (
        <>
          <SectionLabel>{t("eda.tree.orphanPcb")}</SectionLabel>
          {tree.orphanPcbs.map((p) => pcbNode(p, 1, "pcb"))}
        </>
      )}

      {tree.panels.length > 0 && (
        <>
          <SectionLabel>{t("eda.tree.panels")}</SectionLabel>
          {tree.panels.map((p) => pcbNode(p, 1, "panel"))}
        </>
      )}

      <SectionLabel>{t("eda.tree.docs")}</SectionLabel>
      {tree.docs.length === 0 ? (
        <p className="px-3 py-1.5 text-[11px] text-fg-faint">{t("eda.tree.noDocs")}</p>
      ) : (
        // Grouped by directory: two modules each holding a `design.md` must not
        // read as the same file twice. Root-level documents stay ungrouped.
        groupDocs(tree.docs).map((group) => {
          if (group.dir === "") return group.docs.map((doc) => docRow(doc, 1));
          const id = `docdir:${group.dir}`;
          const open = isOpen(id);
          return (
            <div key={id}>
              <Row
                depth={1}
                onClick={() => toggle(id)}
                title={group.dir}
                testPath={id}
                testKind="eda-doc-dir"
                leading={
                  <>
                    <ChevronDown
                      size={11}
                      className={cn("shrink-0 text-fg-faint transition", !open && "-rotate-90")}
                    />
                    <Folder size={12} className="shrink-0 text-fg-subtle" />
                  </>
                }
                label={group.label}
                trailing={
                  <span className="shrink-0 font-mono text-[10px] text-fg-faint">
                    {group.docs.length}
                  </span>
                }
              />
              {open && group.docs.map((doc) => docRow(doc, 2))}
            </div>
          );
        })
      )}
    </div>
  );
}
