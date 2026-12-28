// Extracted from src/server.ts (preserves opsLedger audit middleware & query endpoint)
import type { ServerContext, RequestContext } from './types.js';
import crypto from 'node:crypto';
import { readHeaderValue } from '../runtime/agentIdentity.js';
import { classifyApiEndpoint, summarizeResponseForAudit } from '../runtime/opsLedger.js';

export function attachAuditLedgerMiddleware(ctx: ServerContext, reqCtx: RequestContext): void {
  const { opsLedger, agentIdentityRegistry, resolveWorkspaceForProject, options } = ctx;
  const { req, res, urlPath, getCachedJsonBody } = reqCtx;

    if (urlPath.startsWith('/api/')) {
      const reqMethod = (req.method ?? 'GET').toUpperCase();
      const parsedReqBody = getCachedJsonBody();
      const auditClass = classifyApiEndpoint(reqMethod, urlPath, parsedReqBody);
      if (auditClass.track) {
        const startedAt = Date.now();
        const auditUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const bodyRole = typeof parsedReqBody?.role === 'string' ? parsedReqBody.role : undefined;
        let resolvedIdentity = agentIdentityRegistry.resolveRequestIdentity(req.headers, bodyRole);
        if (!resolvedIdentity.ok) {
          resolvedIdentity = agentIdentityRegistry.resolveRequestIdentity(req.headers);
        }
        const identity = resolvedIdentity.ok ? resolvedIdentity.identity : null;
        const callerRole =
          identity?.role ??
          (resolvedIdentity.ok && resolvedIdentity.authMode === 'human_ui' ? 'human_ui' : null);
        const callerSessionId =
          identity?.sessionId ??
          readHeaderValue(req.headers, 'x-eda-session-id') ??
          (typeof parsedReqBody?.sessionId === 'string' && parsedReqBody.sessionId.trim()
            ? parsedReqBody.sessionId.trim()
            : typeof parsedReqBody?.session_id === 'string' && parsedReqBody.session_id.trim()
              ? parsedReqBody.session_id.trim()
              : null);
        const callerModuleId =
          identity?.moduleId ??
          readHeaderValue(req.headers, 'x-eda-module-id') ??
          (typeof parsedReqBody?.moduleId === 'string' && parsedReqBody.moduleId.trim()
            ? parsedReqBody.moduleId.trim()
            : typeof parsedReqBody?.module_id === 'string' && parsedReqBody.module_id.trim()
              ? parsedReqBody.module_id.trim()
              : null);
        const rawEpoch =
          identity?.dispatchEpoch ??
          parsedReqBody?.dispatchEpoch ??
          parsedReqBody?.dispatch_epoch ??
          readHeaderValue(req.headers, 'x-eda-dispatch-epoch');
        const callerDispatchEpoch =
          typeof rawEpoch === 'number' && Number.isFinite(rawEpoch)
            ? rawEpoch
            : typeof rawEpoch === 'string' && rawEpoch.trim() !== '' && Number.isFinite(Number(rawEpoch))
              ? Number(rawEpoch)
              : null;
        const traceId =
          readHeaderValue(req.headers, 'x-eda-trace-id') ??
          readHeaderValue(req.headers, 'x-request-id') ??
          (typeof parsedReqBody?.trace_id === 'string' && parsedReqBody.trace_id.trim()
            ? parsedReqBody.trace_id.trim()
            : crypto.randomUUID());

        const bodyIdentityObj =
          parsedReqBody?.identity &&
          typeof parsedReqBody.identity === 'object' &&
          !Array.isArray(parsedReqBody.identity)
            ? (parsedReqBody.identity as Record<string, unknown>)
            : undefined;
        const pickWs = (...vals: unknown[]): string | undefined => {
          for (const v of vals) {
            if (typeof v === 'string' && v.trim()) return v.trim();
          }
          return undefined;
        };
        const auditWorkspaceDir =
          pickWs(
            parsedReqBody?.cwd,
            parsedReqBody?.workspacePath,
            bodyIdentityObj?.cwd,
            bodyIdentityObj?.workspacePath,
            auditUrl.searchParams.get('cwd'),
            auditUrl.searchParams.get('workspacePath'),
            identity?.cwd,
          ) ??
          resolveWorkspaceForProject(
            typeof parsedReqBody?.projectUuid === 'string' ? parsedReqBody.projectUuid : undefined,
          ) ??
          options.workspaceDir;

        const MAX_AUDIT_CAPTURE_BYTES = 512 * 1024;
        const respHash = crypto.createHash('sha256');
        const capturedChunks: Buffer[] = [];
        let capturedBytes = 0;
        let captureTruncated = false;
        let auditRecorded = false;
        let inEnd = false;

        const captureChunk = (chunk: unknown, encodingArg: unknown): void => {
          if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
          let buf: Buffer;
          if (Buffer.isBuffer(chunk)) {
            buf = chunk;
          } else if (chunk instanceof Uint8Array) {
            buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          } else if (typeof chunk === 'string') {
            const enc: BufferEncoding =
              typeof encodingArg === 'string' && Buffer.isEncoding(encodingArg)
                ? (encodingArg as BufferEncoding)
                : 'utf8';
            buf = Buffer.from(chunk, enc);
          } else {
            buf = Buffer.from(String(chunk), 'utf8');
          }
          if (buf.length === 0) return;
          respHash.update(buf);
          if (capturedBytes < MAX_AUDIT_CAPTURE_BYTES) {
            const remaining = MAX_AUDIT_CAPTURE_BYTES - capturedBytes;
            if (buf.length <= remaining) {
              capturedChunks.push(buf);
              capturedBytes += buf.length;
            } else {
              capturedChunks.push(buf.subarray(0, remaining));
              capturedBytes += remaining;
              captureTruncated = true;
            }
          } else {
            captureTruncated = true;
          }
        };

        const origWrite = res.write.bind(res);
        const origEnd = res.end.bind(res);

        res.write = ((...args: unknown[]) => {
          if (!inEnd) {
            captureChunk(args[0], args[1]);
          }
          return (origWrite as (...a: unknown[]) => boolean)(...args);
        }) as typeof res.write;

        res.end = ((...args: unknown[]) => {
          if (!auditRecorded) {
            auditRecorded = true;
            captureChunk(args[0], args[1]);
            const responseSha256 = respHash.digest('hex');
            const status = res.statusCode || 200;
            const durationMs = Math.max(0, Date.now() - startedAt);
            let parsedResp: unknown;
            if (capturedBytes > 0 && !captureTruncated) {
              const text = Buffer.concat(capturedChunks).toString('utf8').trim();
              if (text.startsWith('{') || text.startsWith('[')) {
                try {
                  parsedResp = JSON.parse(text);
                } catch {
                  parsedResp = undefined;
                }
              }
            }
            const responseSummary: Record<string, unknown> =
              parsedResp !== undefined
                ? summarizeResponseForAudit(parsedResp)
                : captureTruncated
                  ? { truncated_response_capture: true, captured_bytes: capturedBytes }
                  : {};
            const respOkField =
              parsedResp &&
              typeof parsedResp === 'object' &&
              !Array.isArray(parsedResp) &&
              typeof (parsedResp as Record<string, unknown>).ok === 'boolean'
                ? ((parsedResp as Record<string, unknown>).ok as boolean)
                : undefined;
            const ok = status >= 200 && status < 400 && (respOkField ?? true);
            const requestPayload =
              reqMethod === 'GET' || reqMethod === 'HEAD'
                ? auditUrl.search
                  ? Object.fromEntries(auditUrl.searchParams.entries())
                  : null
                : parsedReqBody ?? null;

            void opsLedger.append(auditWorkspaceDir, {
              trace_id: traceId,
              session_id: callerSessionId,
              role: callerRole,
              module_id: callerModuleId,
              dispatch_epoch: callerDispatchEpoch,
              method: reqMethod,
              endpoint: urlPath,
              category: auditClass.category,
              mutating: auditClass.mutating,
              status,
              ok,
              duration_ms: durationMs,
              request: requestPayload,
              response_summary: responseSummary,
              response_sha256: responseSha256,
            });
          }
          inEnd = true;
          try {
            return (origEnd as (...a: unknown[]) => typeof res)(...args);
          } finally {
            inEnd = false;
          }
        }) as typeof res.end;
      }
    }
}

export async function handleAuditLedgerRoute(ctx: ServerContext, reqCtx: RequestContext): Promise<boolean> {
  const { opsLedger, agentIdentityRegistry, resolveWorkspaceForProject, options } = ctx;
  const { req, urlPath, sendJson } = reqCtx;

    if (urlPath === '/api/eda/audit/ledger' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const resolvedIdentity = agentIdentityRegistry.resolveRequestIdentity(req.headers);
        const identityCwd = resolvedIdentity.ok ? resolvedIdentity.identity?.cwd : undefined;
        const targetWs =
          reqUrl.searchParams.get('cwd')?.trim() ||
          reqUrl.searchParams.get('workspacePath')?.trim() ||
          identityCwd ||
          resolveWorkspaceForProject() ||
          options.workspaceDir;
        const verifyRaw = reqUrl.searchParams.get('verify')?.trim().toLowerCase();
        const verify = verifyRaw === '1' || verifyRaw === 'true';
        const limitRaw = reqUrl.searchParams.get('limit')?.trim();
        const parsedLimit = limitRaw !== undefined && limitRaw !== '' ? Number(limitRaw) : 500;
        const limit = Number.isFinite(parsedLimit)
          ? Math.max(1, Math.min(5000, Math.trunc(parsedLimit)))
          : 500;
        const sessionId =
          reqUrl.searchParams.get('sessionId')?.trim() ||
          reqUrl.searchParams.get('session_id')?.trim() ||
          undefined;
        const mutatingRaw = (
          reqUrl.searchParams.get('mutatingOnly') ?? reqUrl.searchParams.get('mutating_only')
        )
          ?.trim()
          .toLowerCase();
        const mutatingOnly = mutatingRaw === '1' || mutatingRaw === 'true';
        const since = reqUrl.searchParams.get('since')?.trim() || undefined;

        const ledger = await opsLedger.readLedger(targetWs, {
          verify,
          limit,
          sessionId,
          mutatingOnly,
          since,
        });
        sendJson(200, {
          ok: true,
          ledger_path: ledger.ledger_path,
          exists: ledger.exists,
          verification: ledger.verification,
          total: ledger.total,
          entries: ledger.entries,
        });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
  return false;
}
