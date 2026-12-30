// Extracted from src/server.ts
import type { ServerContext, RequestContext } from './types.js';
import path from 'node:path';
import type { MicroJudgeDiffReport, MicroJudgeReport, MicroPlacementMetadata } from '../pcb/microLayoutPlacer.js';

export const formatMicroSummaryForApi = (m: MicroPlacementMetadata) => ({
      tier: m.tier,
      tier_reason: m.tierReason,
      flow_model_id: m.flowModelId,
      judge_model_id: m.judgeModelId,
      k_sampled: m.kSampled,
      k_legalized: m.kLegalized,
      nms_triggered: m.nmsTriggered,
      nms_pair_distance_mm: m.nmsPairDistanceMm,
      winner_source: m.winnerSource,
      winner_label: m.winnerLabel,
      neural_beat_relaxed: m.neuralBeatRelaxed,
      ...(m.fallbackReason ? { fallback_reason: m.fallbackReason } : {}),
      candidates: m.candidates.map((c) => ({
        label: c.label,
        source: c.source,
        critic_score: c.criticScore,
        pref_score: c.prefScore,
        routed: `${c.physical.routedConns}/${c.physical.totalConns}`,
        vias: c.physical.numVias,
        wire_mm: c.physical.wirelengthMm,
        route_engine: c.physical.routeEngine,
      })),
      timings_ms: m.timingsMs,
    });

export const migrateLayoutGateTicket = (ctx: Pick<ServerContext, 'layoutGateTickets' | 'pcbLayout'>, oldTicket: string | undefined, newTicket: string | null | undefined) => {
      const { layoutGateTickets, pcbLayout } = ctx;
      if (!newTicket || oldTicket === newTicket) return;
      const prev = oldTicket ? layoutGateTickets.get(oldTicket) : undefined;
      if (prev) {
        layoutGateTickets.delete(oldTicket!);
        layoutGateTickets.set(newTicket, prev);
        return;
      }
      const liveGate = pcbLayout.getTicketGateContext(newTicket);
      if (liveGate?.moduleId && liveGate.identity) {
        layoutGateTickets.set(newTicket, {
          partitionKey: liveGate.partitionKey,
          identity: liveGate.identity,
          moduleId: liveGate.moduleId,
          ...(liveGate.dispatchEpoch !== undefined ? { dispatchEpoch: liveGate.dispatchEpoch } : {}),
          boardRevision: liveGate.boardRevision,
        });
      }
    };

export const formatMicroJudgeForApi = (report: MicroJudgeReport | MicroJudgeDiffReport) => {
      const isDiff = 'score_delta' in report;
      const hasResolved = isDiff && report.resolved_alerts.length > 0;
      const newAlertKeys = isDiff ? report.new_alerts.map((a) => `${a.ref}:${a.defect}`) : [];
      const hasNew = newAlertKeys.length > 0;
      const hasAlerts = report.alerts.length > 0;
      return {
        status: report.status,
        judge_model_id: report.judge_model_id,
        layout_score: report.layout_score,
        ...(isDiff ? { score_delta: report.score_delta } : {}),
        pref_score: report.pref_score,
        ...(isDiff ? { pref_delta: report.pref_delta } : {}),
        pred_routed_ratio: report.pred_routed_ratio,
        pred_vias: report.pred_vias,
        ...(hasResolved ? { resolved_alerts: report.resolved_alerts } : {}),
        ...(hasNew ? { new_alerts: newAlertKeys } : {}),
        ...(hasAlerts ? { alerts: report.alerts } : {}),
        latency_ms: report.latency_ms,
      };
    };

export const resolveTrustedPcbCwd = (
      ctx: Pick<ServerContext, 'resolveWorkspaceForProject' | 'options'>, 
      body: Record<string, unknown>,
      resolved?: { authMode?: string; identity?: { cwd?: string } | null },
    ): string | undefined => {
      const { resolveWorkspaceForProject, options } = ctx;
      // Prioritize cryptographically signed session cwd first so a stale 60s `projectsCache`
      // from another open EasyEDA tab can never hijack staged patches or undo checkpoints!
      const signedCwd = resolved?.identity?.cwd?.trim();
      if (signedCwd) return path.resolve(signedCwd);
      if (resolved?.authMode === 'human_ui' && typeof body.cwd === 'string' && body.cwd.trim()) {
        return path.resolve(body.cwd.trim());
      }
      const boundProjectWs = resolveWorkspaceForProject();
      if (boundProjectWs) return path.resolve(boundProjectWs);
      if (options.workspaceDir) return path.resolve(options.workspaceDir);
      return undefined;
    };

export const isStrictAnonymousHealthCaller = (ctx: Pick<ServerContext, 'strictAgentIdentity' | 'agentIdentityRegistry'>, req: import('node:http').IncomingMessage): boolean => {
      const { strictAgentIdentity, agentIdentityRegistry } = ctx;
      if (!strictAgentIdentity) return false;
      const resolved = agentIdentityRegistry.resolveRequestIdentity(req.headers);
      return !resolved.ok || !resolved.verified;
    };

export const redactHealthPaths = (val: unknown): unknown => {
      if (typeof val === 'string') {
        if (/^[A-Za-z]:[\\/]/.test(val) || /^\/(?:Users|home|var|opt|etc|tmp|mnt|srv)\//.test(val)) {
          return '[redacted]';
        }
        return val
          .replace(/[A-Za-z]:[\\/][^\s"'`(),;]+/g, '[redacted]')
          .replace(/\/(?:Users|home|var|opt|etc|tmp|mnt|srv)\/[^\s"'`(),;]+/g, '[redacted]');
      }
      if (Array.isArray(val)) return val.map(redactHealthPaths);
      if (val && typeof val === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (/path|dir|binary|script|python|executable|home/i.test(k)) continue;
          out[k] = redactHealthPaths(v);
        }
        return out;
      }
      return val;
    };
