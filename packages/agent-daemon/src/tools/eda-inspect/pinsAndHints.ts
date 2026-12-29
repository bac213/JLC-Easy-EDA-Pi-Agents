import type { EdaBridge } from '../../bridge/edaBridge.js';
import { getSymbolGeometry, resolveShortFlagRef } from '../edaGeometry.js';
import {
  fetchAllSchematicComponents,
  getParsedNetlist,
  resolvePopulateFlags,
  str,
  type ParsedNetlist,
} from './netlist.js';
import {
  captureActivePcbTabSnapshot,
  ensureTargetSchematicPage,
  resolveFirstSchematicPageUuid,
  resolveSourcePageIdentity,
  restorePcbTabSnapshot,
  rotationFromPinSide,
} from './pages.js';

export async function getComponentPins(
  bridge: EdaBridge,
  options: { target_page?: string; designators?: string[]; primitive_ids?: string[] },
) {
  const wantedDes = new Set((options.designators ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean));
  const wantedIds = new Set((options.primitive_ids ?? []).map((id) => id.trim()).filter(Boolean));

  if (wantedDes.size === 0 && wantedIds.size === 0) {
    return { ok: false, error: '请至少提供一个 designators（如 ["U3"]）或 primitive_ids' };
  }

  const pcbTabSnap = await captureActivePcbTabSnapshot(bridge);
  try {
  const effectiveTargetPage =
    options.target_page?.trim() || (pcbTabSnap ? (await resolveFirstSchematicPageUuid(bridge)) ?? '' : '');
  if (effectiveTargetPage) {
    // Fast cross-page pin read via SCH_Document.getElementsInRegion + SCH_SourcePin.getGeometry (no tab switch!)
    try {
      const curActive = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      const wantedLow = effectiveTargetPage.toLowerCase();
      const isAlreadyActive =
        !pcbTabSnap &&
        curActive &&
        (str(curActive.uuid).toLowerCase() === wantedLow ||
          str(curActive.name).toLowerCase() === wantedLow);

      if (!isAlreadyActive) {
        const srcId = await resolveSourcePageIdentity(bridge, effectiveTargetPage);
        if (srcId) {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId: srcId.projectId,
                schematicName: srcId.schematicName,
                pageName: srcId.pageName,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            10000,
          )) as Record<string, unknown> | undefined;

          if (elemRes && elemRes.ok === true && Array.isArray(elemRes.value)) {
            const matched = (elemRes.value as Array<Record<string, unknown>>).filter((el) => {
              if (str(el.type) !== 'Component') return false;
              const id = str(el.primitiveId);
              const des = str(el.designator).toUpperCase();
              return wantedIds.has(id) || wantedDes.has(des);
            });
            if (matched.length > 0) {
              let nl: ParsedNetlist | null = null;
              try {
                nl = await getParsedNetlist(bridge);
              } catch {
                nl = null;
              }
              const srcResults = await Promise.all(
                matched.slice(0, 20).map(async (comp) => {
                  const primitiveId = str(comp.primitiveId);
                  const designator = str(comp.designator);
                  const pgRes = (await bridge.callEda(
                    'sch_SourcePin.getGeometry',
                    [
                      {
                        projectId: srcId.projectId,
                        schematicName: srcId.schematicName,
                        pageName: srcId.pageName,
                        primitiveId,
                      },
                    ],
                    8000,
                  )) as Record<string, unknown> | undefined;
                  const rawPins =
                    pgRes && pgRes.ok === true && Array.isArray(pgRes.value)
                      ? (pgRes.value as Array<Record<string, unknown>>)
                      : [];
                  const nlComp = nl?.components.find(
                    (c) => c.designator.toUpperCase() === designator.toUpperCase(),
                  );
                  const nlPinNet = new Map<string, string>();
                  if (nlComp) {
                    for (const p of nlComp.pins) nlPinNet.set(p.number, p.net);
                  }
                  const pins = rawPins
                    .map((p) => {
                      const num = str(p.pinNumber);
                      return {
                        number: num,
                        name: str(p.pinName),
                        x: p.x,
                        y: p.y,
                        side: str(p.side) || undefined,
                        rotation: rotationFromPinSide(str(p.side)),
                        direction: str(p.direction) || undefined,
                        net: nlPinNet.get(num) ?? '',
                        noConnected: Boolean(p.noConnect ?? p.noConnected),
                        primitiveId: str(p.pinId || p.primitiveId),
                      };
                    })
                    .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

                  const bodyBBox = rawPins[0]?.bodyBBox;
                  return {
                    designator,
                    primitiveId,
                    x: comp.x,
                    y: comp.y,
                    rotation: comp.rotation,
                    ...(bodyBBox ? { body_bbox: bodyBBox } : {}),
                    pin_count: pins.length,
                    pins,
                  };
                }),
              );
              return {
                ok: true,
                page: srcId.pageName,
                via: 'source_no_tab_switch',
                count: srcResults.length,
                components: srcResults,
              };
            }
          }
        }
      }
    } catch {
      // Fallback to active-tab switch below
    }

    const sw = await ensureTargetSchematicPage(bridge, effectiveTargetPage);
    if (!sw.ok) {
      return { ok: false, error: sw.error ?? `切换至原理图页 "${effectiveTargetPage}" 失败` };
    }
  }

  // Fast path: when caller supplies explicit primitive_ids only, fetch them directly without scanning the whole page
  let targets: Array<Record<string, unknown>> = [];
  if (wantedIds.size > 0 && wantedDes.size === 0) {
    const directRes = await Promise.allSettled(
      Array.from(wantedIds).map((id) => bridge.callEda('sch_PrimitiveComponent.get', [id], 6000)),
    );
    const directHits = directRes
      .filter(
        (r): r is PromiseFulfilledResult<Record<string, unknown>> =>
          r.status === 'fulfilled' && Boolean(r.value) && typeof r.value === 'object',
      )
      .map((r) => r.value)
      .filter((c) => {
        const ct = str(c.componentType).toLowerCase();
        return ct === 'part' || ct === 'short_symbol' || Boolean(str(c.designator));
      });
    if (directHits.length > 0) {
      targets = directHits;
    }
  }
  if (targets.length === 0) {
    const rawComps = await fetchAllSchematicComponents(bridge, { types: ['part', 'short_symbol'] });
    const comps = Array.isArray(rawComps) ? rawComps : [];
    targets = comps.filter((c) => {
      const ct = str(c.componentType).toLowerCase();
      if (ct !== 'part' && ct !== 'short_symbol') return false;
      const id = str(c.primitiveId);
      const des = (str(c.designator) || (ct === 'short_symbol' ? (resolveShortFlagRef(id) ?? '') : '')).toUpperCase();
      return wantedIds.has(id) || (des.length > 0 && wantedDes.has(des));
    });
  }

  if (targets.length === 0) {
    // Fallback: if caller passed unplaced library device UUIDs into primitive_ids, inspect their symbol pins directly
    const hexUuids = Array.from(wantedIds).filter((id) => /^[0-9a-f]{16,32}$/i.test(id));
    if (hexUuids.length > 0 && wantedDes.size === 0) {
      const LCSC_SYS_LIB = '0819f05c4eef4c71ace90d822a990e87';
      const libHits: Array<Record<string, unknown>> = [];
      await Promise.all(
        hexUuids.slice(0, 10).map(async (devUuid) => {
          try {
            const dev = (await bridge.callEda('lib_Device.get', [devUuid, LCSC_SYS_LIB], 5000)) as
              | Record<string, unknown>
              | undefined;
            if (!dev || typeof dev !== 'object') return;
            const assoc =
              dev.association && typeof dev.association === 'object'
                ? (dev.association as Record<string, unknown>)
                : null;
            const propOther =
              dev.property &&
              typeof dev.property === 'object' &&
              (dev.property as Record<string, unknown>).otherProperty &&
              typeof (dev.property as Record<string, unknown>).otherProperty === 'object'
                ? ((dev.property as Record<string, unknown>).otherProperty as Record<string, unknown>)
                : null;
            const symUuid =
              str(assoc?.symbolUuid) ||
              str((assoc?.symbol as Record<string, unknown> | undefined)?.uuid) ||
              str(dev.symbolUuid) ||
              str(propOther?.['Symbol']);
            if (!symUuid) return;
            const geom = await getSymbolGeometry(bridge, symUuid, LCSC_SYS_LIB);
            if (!geom) return;
            libHits.push({
              source: 'library_unplaced',
              eda_device_uuid: devUuid,
              name: str(dev.name),
              lcsc: str(propOther?.['Supplier Part']) || undefined,
              pin_count: geom.pins.length,
              pins: geom.pins.map((p) => ({
                number: p.pinNumber,
                name: p.pinName,
                local_x: p.x,
                local_y: p.y,
                side: p.side,
                rotation: p.rotation,
              })),
            });
          } catch {
            // Not a valid system-library device UUID
          }
        }),
      );
      if (libHits.length > 0) {
        return {
          ok: true,
          count: libHits.length,
          components: libHits,
          note: '传入的 ID 不是当前页已放置器件的 primitiveId，已自动按未放置器件库 UUID (eda_device_uuid) 查出其符号引脚定义。日常查未放置器件请优先用 search_parts(lcsc_ids=[...], inspect_eda_lib=true) 或 eda_sch_place(preview_only=true)。',
        };
      }
    }

    const queryParts: string[] = [];
    if (wantedDes.size > 0) queryParts.push(`designators=${[...wantedDes].join(',')}`);
    if (wantedIds.size > 0) queryParts.push(`primitive_ids=${[...wantedIds].join(',')}`);
    return {
      ok: false,
      error: `当前原理图页未找到目标器件（${queryParts.join('; ')}）。注意：本工具仅查当前页已放置器件（可能已被删除或位于其他页）；跨页查询请用 eda_netlist_query，查未放置器件引脚请用 search_parts(lcsc_ids=[...], inspect_eda_lib=true)。`,
    };
  }

  let nl: ParsedNetlist | null = null;
  try {
    nl = await getParsedNetlist(bridge);
  } catch {
    nl = null;
  }

  const results = await Promise.all(
    targets.slice(0, 20).map(async (comp) => {
      const primitiveId = str(comp.primitiveId);
      const isShortSym = str(comp.componentType).toLowerCase() === 'short_symbol';
      const designator = str(comp.designator) || (isShortSym ? (resolveShortFlagRef(primitiveId) ?? primitiveId) : '');
      const rawPins = (await bridge.callEda(
        'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
        [primitiveId],
        8000,
      )) as Array<Record<string, unknown>> | undefined;

      const nlComp = !isShortSym
        ? nl?.components.find((c) => c.designator.toUpperCase() === designator.toUpperCase())
        : undefined;
      const nlPinNet = new Map<string, string>();
      if (nlComp) {
        for (const p of nlComp.pins) nlPinNet.set(p.number, p.net);
      }

      const pins = (Array.isArray(rawPins) ? rawPins : [])
        .map((p) => {
          const num = str(p.pinNumber);
          return {
            number: num,
            name: str(p.pinName),
            x: p.x,
            y: p.y,
            rotation: p.rotation,
            net: nlPinNet.get(num) ?? '',
            noConnected: Boolean(p.noConnected),
            primitiveId: str(p.primitiveId),
          };
        })
        .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

      const other =
        comp.otherProperty && typeof comp.otherProperty === 'object'
          ? (comp.otherProperty as Record<string, unknown>)
          : {};
      const pop = isShortSym
        ? { addIntoBom: false, addIntoPcb: false, dnp: false, populateStatus: undefined }
        : resolvePopulateFlags(
            comp.addIntoBom ?? other['Add into BOM'],
            comp.addIntoPcb ?? other['Convert to PCB'],
            str(other['Value']),
            str(comp.manufacturerId) || str(comp.name),
          );

      const subPart = !isShortSym ? (str(comp.subPartName) || undefined) : undefined;
      return {
        designator,
        primitiveId,
        ...(isShortSym
          ? {
              short_flag: true,
              add_into_bom: false,
              add_into_pcb: false,
              note: '原生零 BOM 短接标志（short_symbol，不进入 BOM/PCB）',
            }
          : {}),
        ...(subPart ? { sub_part: subPart } : {}),
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
        ...(pop.dnp
          ? {
              dnp: true,
              add_into_bom: pop.addIntoBom,
              add_into_pcb: pop.addIntoPcb,
              populate_status: pop.populateStatus,
            }
          : {}),
        pin_count: pins.length,
        pins,
      };
    }),
  );

  return { ok: true, components: results };
  } finally {
    await restorePcbTabSnapshot(bridge, pcbTabSnap);
  }
}

/**
 * Provide actionable hints when a raw `eda_query` call hits an unknown namespace/method,
 * steering the model straight to the real EasyEDA Pro API or our high-level tools.
 */
export function buildEdaRpcHint(method: string, rawError: string): string | undefined {
  const m = method.toLowerCase();
  if (/netflag|netport|netlabel/.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel 命名空间！要获取旗标/端口/导线的 primitiveId、坐标与旋转角请直接调 eda_schematic_summary(include_coords=true, include_wires=true)；要移动/旋转/改名旗标或端口，或给导线挂/改网络标签，请直接调 eda_sch_edit(action="modify", updates=[...], wire_updates=[...])（已内置安全删旧重建与 sch_PrimitiveWire.modify 封装）。';
  }
  if (/sch_primitivewire\.update/.test(m)) {
    return '提示：嘉立创 EDA Pro 中导线修改方法是 sch_PrimitiveWire.modify（不是 update），请优先直接调用 eda_sch_edit(action="modify", wire_updates=[{ wire_id, net }])。';
  }
  if (/sch_net|netlist|schematicnet/.test(m)) {
    return '提示：查询网络与连接请直接调用 eda_netlist_query（支持跨全部原理图页按位号/网络名检索，且自动精简输出）；原始网表 API 为 sch_Netlist.getNetlist()。';
  }
  if (/schematicpage|bypage|allcomponents|sch_schematic/.test(m)) {
    return '提示：获取全部原理图页清单请用 eda_project_overview（底层 API 为 dmt_Schematic.getAllSchematicPagesInfo）；跨页查器件和连线请直接用 eda_netlist_query，无需手动切页。';
  }
  if (/currentdocument|sch_document|dmt_document/.test(m)) {
    return '提示：查询当前打开文档请用 dmt_SelectControl.getCurrentDocumentInfo 或直接调用 eda_project_overview。';
  }
  if (/getallproject/.test(m)) {
    return '提示：查询当前工程信息请用 dmt_Project.getCurrentProjectInfo，或直接调用 eda_project_overview。';
  }
  if (/lib_(device|symbol)\..*pin/i.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 lib_Device.getPinsByDeviceUuid 或 lib_Symbol.getPinsBySymbolUuid！要查未放置器件的立创库符号引脚定义，请直接调用 search_parts(lcsc_ids=["Cxxxx"], inspect_eda_lib=true)，它会自动解析符号源码并返回 eda_symbol_pins；已放置器件请调用 eda_component_pins。';
  }
  if (/footprint/i.test(m) && /lib_/.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 lib_Footprint.getByUuid / getByUuids / getPads 或 lib_Device.getFootprintByUuid！合法 API 为 lib_Footprint.get(footprintUuid, libraryUuid) 或 lib_Footprint.getDocumentSource(footprintUuid, libraryUuid)；查看原理图符号极性与方向请直接用 eda_render_schematic。';
  }
  if (/getallbyprimitiveid|getbyprimitiveid/i.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 getAllByPrimitiveId / getByPrimitiveId！按单个图元 ID 查询器件/旗标/端口的合法 API 是 sch_PrimitiveComponent.get(primitiveId)，按类型拿 ID 列表是 sch_PrimitiveComponent.getAllPrimitiveId("part"|"netflag"|"netport")；查引脚请用 eda_component_pins，查全页旗标/端口 ID 请用 eda_schematic_summary(include_coords=true)。';
  }
  if (/invalid eda api namespace|is not a function/i.test(rawError)) {
    return '提示：常用合法只读 API 包括 dmt_Project.getCurrentProjectInfo、dmt_Schematic.getAllSchematicPagesInfo、dmt_Schematic.getCurrentSchematicPageInfo、dmt_SelectControl.getCurrentDocumentInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId("part"|"netflag"|"netport")、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_PrimitiveRectangle.getAll、sch_Drc.check、lib_Device.getByLcscIds、lib_Symbol.getGeometry。日常查图优先使用 eda_project_overview / eda_schematic_summary(include_coords=true) / eda_netlist_query / eda_component_pins。';
  }
  return undefined;
}
