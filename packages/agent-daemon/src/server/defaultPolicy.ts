// Extracted from src/server.ts
import type { ServerContext, DefaultRoutePolicy } from './types.js';
import { eprj3ReadRoutes } from './httpHelpers.js';
import { CANONICAL_AGENT_ROLES } from '../runtime/agentIdentity.js';

export const PCB_REVIEW_READONLY_CLI_TOOLS = new Set<string>([
      'cli.open_or_switch_pcb',
      'cli.board_info',
      'cli.board_outline_read',
      'cli.layers_stackup_read',
      'cli.design_rules_summary',
      'cli.components_summary_read',
      'cli.components_geometry_read',
      'cli.drc_ratlines_read',
    ]);

export const PCB_SILKSCREEN_READONLY_CLI_TOOLS = new Set<string>([
      'cli.open_or_switch_pcb',
      'cli.board_info',
      'cli.board_outline_read',
      'cli.components_summary_read',
      'cli.components_geometry_read',
    ]);

export const PCB_SILKSCREEN_TOOLS = new Set<string>([
      'silk.auto_designators',
      'silk.auto_annotations',
      'silk.draw_svg',
      'silk.annotate',
      'silk.preview',
    ]);

export function createDefaultRoutePolicyResolver(
  ctx: Pick<
    ServerContext,
    | 'blockFirst'
    | 'PUBLIC_READ_ONLY_HEALTH_ENDPOINTS'
    | 'PCB_GATE_STATUS_ROLES'
    | 'PCB_CONSTRAINTS_READ_ROLES'
    | 'PCB_GATE_ACTION_POLICIES'
    | 'AUTHENTICATED_GET_ROUTES'
    | 'READ_ONLY_POST_ROUTES'
    | 'KNOWLEDGE_MODULE_RESERVED_PATHS'
    | 'KNOWLEDGE_LESSON_RESERVED_PATHS'
  >,
) {
  const {
    blockFirst,
    PUBLIC_READ_ONLY_HEALTH_ENDPOINTS,
    PCB_GATE_STATUS_ROLES,
    PCB_CONSTRAINTS_READ_ROLES,
    PCB_GATE_ACTION_POLICIES,
    AUTHENTICATED_GET_ROUTES,
    READ_ONLY_POST_ROUTES,
    KNOWLEDGE_MODULE_RESERVED_PATHS,
    KNOWLEDGE_LESSON_RESERVED_PATHS,
  } = ctx;

    const resolveToolsRunAllowedRoles = (body: Record<string, unknown> | undefined): readonly string[] => {
      const modeRaw = typeof body?.mode === 'string' ? body.mode.trim() : '';
      const tid = typeof body?.tool_id === 'string' ? body.tool_id.trim() : '';
      const hasDoc = Boolean(body?.doc_target || body?.doc_search || body?.doc_class);
      const hasScript = typeof body?.script === 'string' && body.script.trim().length > 0;
      const wantsApply = body?.apply === true;
      const inferredMode =
        modeRaw === 'cli_doc' || modeRaw === 'cli_script' || modeRaw === 'sandbox' || modeRaw === 'tool'
          ? modeRaw
          : hasDoc
            ? 'cli_doc'
            : tid
              ? 'tool'
              : 'sandbox';

      if (inferredMode === 'cli_doc' || inferredMode === 'cli_script') {
        // Purified 3-role architecture: full EasyEDA CLI & micro-ops belong to pcb_floorplan (NEVER pcb_review!)
        return ['pcb_floorplan', 'general'];
      }
      if (inferredMode === 'sandbox' || hasScript) {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'general'];
      }
      // mode === 'tool'
      if (PCB_SILKSCREEN_TOOLS.has(tid)) {
        // Dedicated P5 silkscreen/artwork tools belong strictly to `pcb_silkscreen` (+ `general`) so P1~P4 stay 100% electrical-pure!
        return ['pcb_silkscreen', 'general'];
      }
      const spec = tid ? blockFirst.getToolSpec(tid) : null;
      if (!spec) {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general'];
      }
      if (spec.kind === 'cli_script') {
        if (PCB_SILKSCREEN_READONLY_CLI_TOOLS.has(tid)) {
          return ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'];
        }
        // pcb_review may only execute allowlisted read-only inspection/tab-switch CLI recipes (never import/write scripts!)
        if (PCB_REVIEW_READONLY_CLI_TOOLS.has(tid)) {
          return ['pcb_floorplan', 'pcb_review', 'general'];
        }
        return ['pcb_floorplan', 'general'];
      }
      if (spec.kind === 'block') {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'general'];
      }
      if (spec.kind === 'analyze') {
        return wantsApply ? ['general'] : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'general'];
      }
      // Dual-mode sandbox placement & joint-reroute diagnostic rulers (`place.rework_region`,
      // `place.relative`, `place.array`, `route.joint_reroute`):
      // `pcb_layout` may iterate purely in memory (`apply=false`) to diagnose blocking nets or emit
      // a scope-verified `staged_id`, while live landing (`apply=true`) stays strictly `pcb_floorplan`/`general`!
      if (
        tid === 'place.rework_region' ||
        tid === 'place.relative' ||
        tid === 'place.array' ||
        tid === 'route.joint_reroute'
      ) {
        return wantsApply ? ['pcb_floorplan', 'general'] : ['pcb_floorplan', 'pcb_layout', 'general'];
      }
      // spec.kind === 'patch' (routing/pour/gloss/via): owned exclusively by pcb_floorplan & general!
      // NEVER pcb_layout, NEVER pcb_review, and NEVER pcb_silkscreen (copper-immutable!).
      return ['pcb_floorplan', 'general'];
    };

    const resolveDefaultRoutePolicy = (
      method: string,
      routePath: string,
      body: Record<string, unknown> | undefined,
      query: URLSearchParams,
    ): DefaultRoutePolicy => {
      const bodyTicket =
        typeof body?.ticket === 'string' && body.ticket.trim()
          ? body.ticket.trim()
          : query.get('ticket')?.trim() || undefined;

      if (method === 'GET') {
        if (routePath === '/api/eda/pcb/ticket-context') {
          return {
            allowedRoles: ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (routePath === '/api/eda/pcb/gate/status') {
          return { allowedRoles: PCB_GATE_STATUS_ROLES };
        }
        if (routePath === '/api/eda/pcb/constraints') {
          return { allowedRoles: PCB_CONSTRAINTS_READ_ROLES };
        }
        if (routePath === '/api/eda/pcb/layout') {
          return { allowedRoles: ['pcb_layout', 'general'] };
        }
        if (
          AUTHENTICATED_GET_ROUTES.has(routePath) ||
          eprj3ReadRoutes.has(routePath) ||
          (routePath.startsWith('/api/knowledge/modules/') && !KNOWLEDGE_MODULE_RESERVED_PATHS.has(routePath)) ||
          (routePath.startsWith('/api/knowledge/lessons/') && !KNOWLEDGE_LESSON_RESERVED_PATHS.has(routePath)) ||
          /^\/api\/memory\/parts\/[^/]+$/.test(routePath)
        ) {
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        return { allowedRoles: [] };
      }

      if (method === 'POST') {
        if (routePath === '/api/knowledge/schemes/search') {
          return { allowedRoles: ['orchestrator', 'selection', 'audit', 'pcb_handoff', 'general'] };
        }
        if (READ_ONLY_POST_ROUTES.has(routePath) || routePath.startsWith('/api/eda/inspect/')) {
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/eda/pcb/constraints') {
          if (body?.action === 'read') {
            return { allowedRoles: PCB_CONSTRAINTS_READ_ROLES };
          }
          const touchesLocks = body?.locked_refs !== undefined;
          const hasDesignConstraintFields =
            body?.assembly_sides !== undefined ||
            body?.default_via_hole_mm !== undefined ||
            body?.default_via_diameter_mm !== undefined ||
            body?.default_via === true ||
            Array.isArray(body?.net_rules) ||
            Array.isArray(body?.assembly_clearances) ||
            Array.isArray(body?.protected_exits) ||
            Array.isArray(body?.priority_targets) ||
            Array.isArray(body?.pin_name_overrides);
          if (!touchesLocks && hasDesignConstraintFields) {
            return { allowedRoles: ['pcb_floorplan', 'pcb_layout', 'general'], checkModuleScope: true };
          }
          return { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true };
        }
        if (routePath === '/api/eda/pcb/handoff/save') {
          return { allowedRoles: ['audit', 'pcb_handoff', 'general'] };
        }
        if (
          routePath === '/api/eda/pcb/ticket-context' ||
          routePath === '/api/eda/pcb/trial-edit' ||
          routePath === '/api/eda/pcb/voxel-plan' ||
          routePath === '/api/eda/pcb/export-module-digest'
        ) {
          return {
            allowedRoles: ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (routePath === '/api/eda/pcb/layout') {
          const layoutAct = typeof body?.action === 'string' ? body.action.trim() : '';
          return {
            allowedRoles:
              layoutAct === 'confirm' || layoutAct === 'confirmCombined'
                ? ['general']
                : ['pcb_layout', 'general'],
            checkModuleScope: true,
            ticket: bodyTicket,
          };
        }
        if (
          routePath === '/api/eda/pcb/floorplan/preview' ||
          routePath === '/api/eda/pcb/floorplan/save' ||
          routePath === '/api/eda/pcb/floorplan/draft' ||
          routePath === '/api/eda/pcb/board-outline' ||
          routePath === '/api/eda/pcb/trunk-route/preview'
        ) {
          return { allowedRoles: ['pcb_floorplan', 'general'] };
        }
        if (routePath === '/api/eda/pcb/blocks/pack') {
          return {
            allowedRoles:
              body?.apply === true ? ['general'] : ['pcb_floorplan', 'pcb_review', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/blocks/build') {
          return {
            allowedRoles: ['pcb_floorplan', 'pcb_layout', 'general'],
            checkModuleScope: body?.action !== 'list' && !(body?.action === 'delete' && body?.clear_all === true),
          };
        }
        if (routePath === '/api/eda/pcb/tools/save') {
          return {
            allowedRoles:
              body?.kind === 'cli_script' || body?.kind === 'patch'
                ? ['pcb_floorplan', 'general']
                : ['pcb_floorplan', 'pcb_layout', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/tools/search') {
          return { allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/pcb/tools/spec') {
          const wantsSource = body?.include_source === true;
          return {
            allowedRoles: wantsSource
              ? ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/tools/run') {
          return {
            allowedRoles: resolveToolsRunAllowedRoles(body),
            checkModuleScope: true,
          };
        }
        if (routePath === '/api/eda/pcb/patch') {
          const act = typeof body?.action === 'string' ? body.action.trim() : '';
          if (act === 'screenshot' || act === 'list_undo' || act === 'undo') {
            return { allowedRoles: ['pcb_review', 'pcb_silkscreen', 'general'] };
          }
          return { allowedRoles: ['pcb_review', 'general'] };
        }
        if (routePath === '/api/eda/pcb/dfm') {
          const isSilkOnlyDfm =
            body?.scope === 'silkscreen' &&
            (body?.open_in_external_dfm === undefined || body?.open_in_external_dfm === 'none');
          return {
            allowedRoles: isSilkOnlyDfm ? ['pcb_review', 'pcb_silkscreen', 'general'] : ['pcb_review', 'general'],
          };
        }
        if (routePath === '/api/eda/pcb/simulate') {
          return { allowedRoles: ['pcb_review', 'general'] };
        }
        if (routePath === '/api/eda/pcb/review/submit') {
          return { allowedRoles: ['pcb_review', 'general'] };
        }
        if (routePath === '/api/eda/pcb/review/contract') {
          return { allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/pcb/workorder/reconcile') {
          return { allowedRoles: ['audit', 'pcb_handoff', 'pcb_floorplan', 'general'] };
        }
        if (routePath === '/api/eda/pcb/passive-array/plan') {
          return { allowedRoles: ['pcb_layout', 'general'], checkModuleScope: true };
        }
        if (routePath === '/api/eda/pcb/gate/status') {
          if (body?.action === undefined || body?.action === 'status') {
            return { allowedRoles: PCB_GATE_STATUS_ROLES };
          }
          if (typeof body?.action === 'string') {
            const action = body.action.trim();
            if (action === 'record_verified_workorders') {
              // Allow authenticated callers through to the handler's unconditional 403 forbidden_internal_action
              // while still rejecting anonymous callers under strictAgentIdentity=true.
              return { allowedRoles: CANONICAL_AGENT_ROLES };
            }
            const actionPolicy = PCB_GATE_ACTION_POLICIES[action];
            if (actionPolicy) {
              return {
                allowedRoles: actionPolicy.allowedRoles,
                checkModuleScope: actionPolicy.checkModuleScope,
              };
            }
          }
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/eda/rpc') {
          const mode = body?.mode === 'mutate' ? 'mutate' : 'query';
          return {
            allowedRoles: mode === 'mutate' ? ['script'] : CANONICAL_AGENT_ROLES,
            requireIdentityAlways: mode === 'mutate',
          };
        }
        if (routePath === '/api/eda/lib/search-footprint' || routePath === '/api/eda/lib/inspect') {
          return { allowedRoles: ['library', 'selection', 'orchestrator', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/lib/build-device' || routePath === '/api/eda/lib/complete-module') {
          return { allowedRoles: ['library', 'general'], requireIdentityAlways: true };
        }
        if (routePath === '/api/eda/sch/electrical-verify') {
          return { allowedRoles: ['selection', 'audit', 'general'] };
        }
        if (routePath === '/api/eda/sch/audit') {
          return { allowedRoles: ['audit', 'script', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/eda/sch/tidy') {
          return { allowedRoles: ['script', 'audit'], requireIdentityAlways: true };
        }
        if (routePath === '/api/eda/sch/ensure-page') {
          return {
            allowedRoles: ['orchestrator', 'script', 'audit', 'system'],
            requireIdentityAlways: true,
            extraAllowedRoles: ['system'],
          };
        }
        if (routePath.startsWith('/api/eda/sch/')) {
          const allowedRoles =
            routePath === '/api/eda/sch/connect' || routePath === '/api/eda/sch/edit'
              ? ['script', 'audit']
              : ['script'];
          return { allowedRoles, requireIdentityAlways: true };
        }
        if (routePath === '/api/workflow/plan') {
          return { allowedRoles: ['orchestrator', 'general'] };
        }
        if (routePath === '/api/workflow/module/sync-blueprint') {
          return { allowedRoles: ['audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/workflow/eco/pin-swap') {
          const act = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : 'list';
          if (act === 'list' || act === 'inspect' || act === 'verify_pcb') {
            return {
              allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'orchestrator', 'script', 'audit', 'general'],
            };
          }
          if (act === 'sync_to_pcb') {
            return { allowedRoles: ['pcb_floorplan', 'general'] };
          }
          return { allowedRoles: ['pcb_floorplan', 'orchestrator', 'script', 'audit', 'general'] };
        }
        if (routePath === '/api/workflow/artifact' || routePath === '/api/workflow/task-status') {
          return { allowedRoles: ['orchestrator', 'selection', 'library', 'script', 'audit', 'general'] };
        }
        if (routePath === '/api/knowledge/lessons/record') {
          const rawTrust =
            typeof body?.trust_level === 'string'
              ? body.trust_level.trim().toLowerCase()
              : typeof body?.trustLevel === 'string'
                ? body.trustLevel.trim().toLowerCase()
                : body?.kind === 'guideline'
                  ? 'verified'
                  : 'candidate';
          if (rawTrust === 'verified' || rawTrust === 'board_proven') {
            return { allowedRoles: ['audit', 'pcb_review', 'orchestrator'] };
          }
          return { allowedRoles: CANONICAL_AGENT_ROLES };
        }
        if (routePath === '/api/knowledge/lessons/feedback') {
          return { allowedRoles: ['pcb_review', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/instantiate') {
          return { allowedRoles: ['selection', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/ingest') {
          return { allowedRoles: ['audit', 'orchestrator', 'selection', 'general'] };
        }
        if (routePath === '/api/knowledge/modules/seed') {
          return { allowedRoles: ['orchestrator', 'general'] };
        }
        if (routePath.startsWith('/api/knowledge/modules/') && routePath.endsWith('/verify')) {
          return { allowedRoles: ['audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/memory/parts' || routePath === '/api/parts/datasheet-facts') {
          return { allowedRoles: ['selection', 'library', 'audit', 'orchestrator', 'general'] };
        }
        if (routePath === '/api/eda/neural/reload' || routePath === '/api/eda/neural/test') {
          return { allowedRoles: [] };
        }
        // Admin/maintenance mutations (memory reindex/compact/merge/restore/export/space/test,
        // ocr/vision test, proposals/dismiss, migration/*, workspace/*, worktrees) + deny-by-default fallback:
        return { allowedRoles: [] };
      }

      if (method === 'PATCH' || method === 'DELETE') {
        if (
          routePath.startsWith('/api/knowledge/modules/') &&
          !KNOWLEDGE_MODULE_RESERVED_PATHS.has(routePath) &&
          !routePath.endsWith('/verify')
        ) {
          return { allowedRoles: ['audit', 'orchestrator', 'general'] };
        }
        if (
          routePath.startsWith('/api/knowledge/lessons/') &&
          !KNOWLEDGE_LESSON_RESERVED_PATHS.has(routePath)
        ) {
          if (method === 'PATCH') {
            const rawTrust =
              typeof body?.trust_level === 'string'
                ? body.trust_level.trim().toLowerCase()
                : typeof body?.trustLevel === 'string'
                  ? body.trustLevel.trim().toLowerCase()
                  : '';
            if (rawTrust === 'verified' || rawTrust === 'board_proven') {
              return { allowedRoles: ['audit', 'pcb_review', 'orchestrator'] };
            }
          }
          return { allowedRoles: ['audit', 'pcb_review', 'orchestrator', 'general'] };
        }
        // Admin/maintenance PATCH/DELETE (e.g. /api/memory/parts/:id, /api/eda/migration/staging) + fallback:
        return { allowedRoles: [] };
      }

      // Deny-by-default fallback for any other HTTP method (e.g. PUT) under /api/*
      return { allowedRoles: [] };
    };

  return { resolveToolsRunAllowedRoles, resolveDefaultRoutePolicy };
}
