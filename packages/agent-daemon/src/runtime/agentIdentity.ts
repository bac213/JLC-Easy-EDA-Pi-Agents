import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CANONICAL_AGENT_ROLES = [
  'orchestrator',
  'selection',
  'library',
  'script',
  'audit',
  'pcb_handoff',
  'pcb_floorplan',
  'pcb_layout',
  'pcb_review',
  'pcb_silkscreen',
  'general',
] as const;

export type CanonicalAgentRole = (typeof CANONICAL_AGENT_ROLES)[number];

export type AgentRoleStage = 'S1' | 'S2' | 'S2.5' | 'S3' | 'S4' | 'P1-P3' | 'P2' | 'P4' | 'P5' | 'general';

export interface AgentRoleProfile {
  readonly role: CanonicalAgentRole;
  readonly displayName: string;
  readonly stage: AgentRoleStage;
  readonly canonicalStageRole: CanonicalAgentRole;
  readonly allowedCapabilities: readonly string[];
  readonly forbiddenCapabilities: readonly string[];
}

const CANONICAL_ROLE_SET: ReadonlySet<string> = new Set<string>(CANONICAL_AGENT_ROLES);

export const ROLE_PROFILES: Readonly<Record<CanonicalAgentRole, AgentRoleProfile>> = Object.freeze({
  orchestrator: {
    role: 'orchestrator',
    displayName: '主控编排架构师 (S1 Orchestrator)',
    stage: 'S1',
    canonicalStageRole: 'orchestrator',
    allowedCapabilities: [
      'workflow.plan',
      'knowledge.schemes.search',
      'knowledge.lessons.feedback',
      'pcb.handoff_to_pcb',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'pcb.patch.apply',
    ],
  },
  selection: {
    role: 'selection',
    displayName: '器件选型与电路设计专家 (S2 Selection)',
    stage: 'S2',
    canonicalStageRole: 'selection',
    allowedCapabilities: [
      'parts.search',
      'parts.datasheet',
      'eda.lib.search',
      'knowledge.schemes.search',
      'eda.sch.electrical_verify',
      'workflow.artifact.selection',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.lib.build',
      'eda.sch.place',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
      'pcb.handoff.save',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'knowledge.lessons.feedback',
    ],
  },
  library: {
    role: 'library',
    displayName: '器件与封装建库专员 (S2.5 Library)',
    stage: 'S2.5',
    canonicalStageRole: 'library',
    allowedCapabilities: [
      'eda.lib.search',
      'eda.lib.build',
      'parts.search',
      'parts.datasheet',
      'web.search',
      'workflow.artifact.library',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
      'eda.sch.electrical_verify',
      'pcb.handoff.save',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'pcb.review.submit',
      'knowledge.lessons.feedback',
    ],
  },
  script: {
    role: 'script',
    displayName: '原理图构建与连线执行器 (S3 Script)',
    stage: 'S3',
    canonicalStageRole: 'script',
    allowedCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.ensure_page',
      'eda.sch.place',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
    ],
    forbiddenCapabilities: [
      'eda.sch.electrical_verify',
      'pcb.handoff.save',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'pcb.review.submit',
      'knowledge.lessons.feedback',
    ],
  },
  audit: {
    role: 'audit',
    displayName: '原理图审计与PCB交接官 (S4 Audit)',
    stage: 'S4',
    canonicalStageRole: 'audit',
    allowedCapabilities: [
      'eda.sch.audit',
      'eda.sch.electrical_verify',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
      'pcb.handoff.save',
      'knowledge.schemes.search',
      'knowledge.lessons.feedback',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'pcb.review.submit',
    ],
  },
  pcb_handoff: {
    role: 'pcb_handoff',
    displayName: 'PCB交接与工单核验官 (S4 PCB Handoff)',
    stage: 'S4',
    canonicalStageRole: 'audit',
    allowedCapabilities: [
      'pcb.handoff.scan',
      'pcb.handoff.save',
      'pcb.workorder.reconcile',
      'pcb.gate.status',
      'pcb.gate.mark_brief_ready',
      'pcb.gate.sync_board_revision',
      'knowledge.schemes.search',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.floorplan.write',
      'pcb.layout.edit',
      'pcb.review.submit',
      'knowledge.lessons.feedback',
    ],
  },
  pcb_floorplan: {
    role: 'pcb_floorplan',
    displayName: 'PCB编排与布线施工主脑 (PCB Orchestrator & Implementer)',
    stage: 'P1-P3',
    canonicalStageRole: 'pcb_floorplan',
    allowedCapabilities: [
      'pcb.overview',
      'pcb.board_outline.set',
      'pcb.blocks.build',
      'pcb.blocks.pack',
      'pcb.tools.search',
      'pcb.tools.spec',
      'pcb.tools.run.cli_doc',
      'pcb.tools.run.cli_script',
      'pcb.tools.run.sandbox',
      'pcb.tools.run.patch',
      'pcb.tools.run.analyze',
      'pcb.tools.save',
      'pcb.subsession.dispatch',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.patch.apply',
      'pcb.review.submit',
      'knowledge.lessons.feedback',
    ],
  },
  pcb_layout: {
    role: 'pcb_layout',
    displayName: 'PCB局部异形成块执行器 (Block-First Local Sandbox)',
    stage: 'P2',
    canonicalStageRole: 'pcb_layout',
    allowedCapabilities: [
      'pcb.overview',
      'pcb.blocks.build',
      'pcb.tools.search',
      'pcb.tools.spec',
      'pcb.tools.run.block',
      'pcb.tools.run.region_rework',
      'pcb.tools.run.analyze',
      'pcb.tools.save.block',
      'pcb.constraints.read',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.handoff.save',
      'pcb.blocks.pack',
      'pcb.blocks.pin_world_pos',
      'pcb.tools.run.cli_script',
      'pcb.patch.apply',
      'pcb.review.submit',
      'knowledge.lessons.feedback',
    ],
  },
  pcb_review: {
    role: 'pcb_review',
    displayName: 'PCB纯终审、唯一落盘闸门与DFM/仿真签收官 (PCB Pure Review & Landing Gate)',
    stage: 'P4',
    canonicalStageRole: 'pcb_review',
    allowedCapabilities: [
      'pcb.overview',
      'pcb.patch.list_staged',
      'pcb.patch.review_staged',
      'pcb.patch.apply',
      'pcb.patch.undo',
      'pcb.patch.detailed_drc',
      'pcb.patch.ratlines',
      'pcb.patch.screenshot',
      'pcb.patch.export',
      'pcb.patch.dfm_check',
      'pcb.patch.simulate',
      'pcb.tools.search',
      'pcb.tools.spec',
      'pcb.tools.run.cli_readonly',
      'pcb.tools.run.analyze',
      'knowledge.lessons.feedback',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.blocks.build',
      'pcb.blocks.pack',
      'pcb.tools.run.patch',
      'pcb.tools.run.cli_script',
      'pcb.tools.save',
    ],
  },
  pcb_silkscreen: {
    role: 'pcb_silkscreen',
    displayName: 'PCB丝印与板面美工专员 (P5 Silkscreen & SVG Artwork · 铜皮绝对只读)',
    stage: 'P5',
    canonicalStageRole: 'pcb_silkscreen',
    allowedCapabilities: [
      'pcb.overview',
      'pcb.constraints.read',
      'pcb.tools.search',
      'pcb.tools.spec',
      'pcb.tools.run.silk',
      'pcb.tools.run.cli_readonly',
      'pcb.patch.screenshot',
      'pcb.patch.undo_silk',
      'pcb.patch.dfm_silkscreen',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'pcb.board_outline.set',
      'pcb.blocks.build',
      'pcb.blocks.pack',
      'pcb.tools.run.copper_patch',
      'pcb.tools.run.cli_script',
      'pcb.tools.save',
      'pcb.patch.apply',
      'pcb.patch.export',
      'pcb.patch.simulate',
    ],
  },
  general: {
    role: 'general',
    displayName: '通用交互助手 (General)',
    stage: 'general',
    canonicalStageRole: 'general',
    allowedCapabilities: [
      'eda.lib.search',
      'eda.lib.build',
      'eda.sch.electrical_verify',
      'pcb.handoff.save',
      'pcb.board_outline.set',
      'pcb.floorplan.draft',
      'pcb.floorplan.preview',
      'pcb.floorplan.save',
      'pcb.trunk_route.preview',
      'pcb.workorder.reconcile',
      'pcb.passive_array.plan',
      'pcb.ticket_context',
      'pcb.trial_edit',
      'pcb.export_module_digest',
      'pcb.gate.status',
      'knowledge.schemes.search',
      'knowledge.lessons.feedback',
    ],
    forbiddenCapabilities: [
      'eda.rpc.mutate',
      'eda.sch.place',
      'eda.sch.connect',
      'eda.sch.edit',
      'eda.sch.tidy',
    ],
  },
});

export function canonicalizeRole(raw: unknown): CanonicalAgentRole | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'pcb_orchestrator') return 'pcb_floorplan';
  if (CANONICAL_ROLE_SET.has(normalized)) {
    return normalized as CanonicalAgentRole;
  }
  return null;
}

export type HeaderBag = Record<string, string | string[] | undefined>;

export function readHeaderValue(headers: HeaderBag | undefined | null, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, raw] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed || undefined;
    }
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string' && item.trim()) return item.trim();
      }
    }
  }
  return undefined;
}

export type IdentityAuthMode = 'signed_token' | 'role_header' | 'human_ui' | 'anonymous';

export type IdentityErrorCode =
  | 'control_secret_required'
  | 'invalid_identity_token'
  | 'role_spoof_detected'
  | 'invalid_agent_role'
  | 'missing_agent_identity'
  | 'role_forbidden'
  | 'module_scope_violation';

export interface AgentIdentityRegistryOptions {
  piAgentDir?: string;
  signingSecret?: string;
  controlSecret?: string;
  defaultTtlMs?: number;
}

export interface RegisterSessionInput {
  sessionId: string;
  role: string;
  cwd?: string;
  targetPage?: string;
  moduleId?: string;
  reworkRefs?: string[];
  dispatchEpoch?: number;
  ttlMs?: number;
}

export interface RegisteredAgentIdentity {
  sessionId: string;
  role: CanonicalAgentRole;
  canonicalStage: AgentRoleStage;
  canonicalStageRole: CanonicalAgentRole;
  displayName: string;
  cwd?: string;
  targetPage?: string;
  moduleId?: string;
  reworkRefs?: string[];
  dispatchEpoch?: number;
  iat: number;
  exp: number;
  jti: string;
}

export interface ResolvedAgentIdentity {
  role: string;
  canonicalStage: AgentRoleStage | null;
  canonicalStageRole: CanonicalAgentRole | null;
  displayName: string | null;
  sessionId?: string;
  cwd?: string;
  targetPage?: string;
  moduleId?: string;
  reworkRefs?: string[];
  dispatchEpoch?: number;
  iat?: number;
  exp?: number;
  jti?: string;
}

export type ResolvedRequestIdentity =
  | {
      ok: true;
      authMode: IdentityAuthMode;
      verified: boolean;
      identity: ResolvedAgentIdentity | null;
    }
  | {
      ok: false;
      status: 403;
      code: IdentityErrorCode;
      error: string;
    };

export interface EndpointAuthPolicy {
  allowedRoles: readonly string[];
  requireIdentityAlways?: boolean;
  strictMode?: boolean;
  moduleId?: string;
  dispatchEpoch?: number;
  endpoint?: string;
}

export type EndpointAuthResult =
  | { ok: true }
  | {
      ok: false;
      status: 403;
      code: IdentityErrorCode;
      error: string;
    };

interface SignedTokenPayload {
  sid: string;
  role: CanonicalAgentRole;
  cwd?: string;
  targetPage?: string;
  moduleId?: string;
  reworkRefs?: string[];
  dispatchEpoch?: number;
  iat: number;
  exp: number;
  jti: string;
}

const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_REVOKED_JTI_CACHE = 4096;

function safeTimingEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function normalizeOptionalEpoch(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export class AgentIdentityRegistry {
  private readonly signingSecret: string;
  private readonly controlSecret: string;
  private readonly controlSecretPath: string | null;
  private readonly defaultTtlMs: number;
  private readonly sessionsById = new Map<string, RegisteredAgentIdentity>();
  private readonly tokensByJti = new Map<string, RegisteredAgentIdentity>();
  private readonly revokedJtis = new Set<string>();

  constructor(opts: AgentIdentityRegistryOptions = {}) {
    this.signingSecret =
      normalizeOptionalString(opts.signingSecret) ??
      normalizeOptionalString(process.env.EDA_IDENTITY_SECRET) ??
      crypto.randomBytes(32).toString('hex');
    this.controlSecret =
      normalizeOptionalString(opts.controlSecret) ??
      normalizeOptionalString(process.env.EDA_CONTROL_SECRET) ??
      crypto.randomBytes(32).toString('hex');
    this.defaultTtlMs =
      typeof opts.defaultTtlMs === 'number' && Number.isFinite(opts.defaultTtlMs) && opts.defaultTtlMs > 0
        ? Math.floor(opts.defaultTtlMs)
        : DEFAULT_TOKEN_TTL_MS;

    const piDir = normalizeOptionalString(opts.piAgentDir);
    if (piDir) {
      const secretFile = path.join(piDir, '.control-secret');
      this.controlSecretPath = secretFile;
      try {
        fs.mkdirSync(piDir, { recursive: true });
        fs.writeFileSync(secretFile, `${this.controlSecret}\n`, { encoding: 'utf8', mode: 0o600 });
        try {
          fs.chmodSync(secretFile, 0o600);
        } catch {
          // Best-effort POSIX permission hardening (no-op on Windows)
        }
      } catch {
        // Non-fatal if piAgentDir is read-only; in-memory secret still works
      }
    } else {
      this.controlSecretPath = null;
    }
  }

  getControlSecret(): string {
    return this.controlSecret;
  }

  getControlSecretPath(): string | null {
    return this.controlSecretPath;
  }

  verifyControlSecret(headerValue?: string | null): boolean {
    if (typeof headerValue !== 'string') return false;
    const trimmed = headerValue.trim();
    if (!trimmed) return false;
    return safeTimingEqualUtf8(trimmed, this.controlSecret);
  }

  private signPayloadB64(payloadB64: string): Buffer {
    return crypto.createHmac('sha256', this.signingSecret).update(`v1.${payloadB64}`).digest();
  }

  private markJtiRevoked(jti: string): void {
    if (this.revokedJtis.size >= MAX_REVOKED_JTI_CACHE) {
      const oldest = this.revokedJtis.values().next().value;
      if (oldest) this.revokedJtis.delete(oldest);
    }
    this.revokedJtis.add(jti);
  }

  private verifySignedTokenStructure(
    token: string,
  ): { ok: true; payload: SignedTokenPayload } | { ok: false; error: string } {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
      return { ok: false, error: '身份令牌格式无效，须为 v1.<payload>.<signature>' };
    }
    const payloadB64 = parts[1];
    const sigB64 = parts[2];
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return { ok: false, error: '身份令牌签名编码无效' };
    }
    if (providedSig.length === 0 || providedSig.toString('base64url') !== sigB64) {
      return { ok: false, error: '身份令牌签名格式异常' };
    }
    const expectedSig = this.signPayloadB64(payloadB64);
    if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
      return { ok: false, error: '身份令牌 HMAC 签名校验失败（疑似被篡改）' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, error: '身份令牌载荷 JSON 解析失败' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '身份令牌载荷结构无效' };
    }
    const raw = parsed as Record<string, unknown>;
    const sid = normalizeOptionalString(raw.sid);
    const role = canonicalizeRole(raw.role);
    const jti = normalizeOptionalString(raw.jti);
    const iat = typeof raw.iat === 'number' && Number.isFinite(raw.iat) ? raw.iat : NaN;
    const exp = typeof raw.exp === 'number' && Number.isFinite(raw.exp) ? raw.exp : NaN;
    if (!sid || !role || !jti || !Number.isFinite(iat) || !Number.isFinite(exp)) {
      return { ok: false, error: '身份令牌缺少必要签发声明 (sid/role/jti/iat/exp)' };
    }
    const cwd = normalizeOptionalString(raw.cwd);
    const targetPage = normalizeOptionalString(raw.targetPage);
    const moduleId = normalizeOptionalString(raw.moduleId);
    const reworkRefs = Array.isArray(raw.reworkRefs)
      ? raw.reworkRefs.map((s) => String(s ?? '').trim()).filter(Boolean)
      : undefined;
    const dispatchEpoch = normalizeOptionalEpoch(raw.dispatchEpoch);
    return {
      ok: true,
      payload: {
        sid,
        role,
        ...(cwd ? { cwd } : {}),
        ...(targetPage ? { targetPage } : {}),
        ...(moduleId ? { moduleId } : {}),
        ...(reworkRefs && reworkRefs.length ? { reworkRefs } : {}),
        ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
        iat,
        exp,
        jti,
      },
    };
  }

  registerSession(input: RegisterSessionInput): {
    identityToken: string;
    identity: RegisteredAgentIdentity;
  } {
    const sessionId = normalizeOptionalString(input?.sessionId);
    if (!sessionId) {
      throw new Error('注册 Agent 会话失败：sessionId 不能为空');
    }
    const role = canonicalizeRole(input?.role);
    if (!role) {
      throw new Error(`注册 Agent 会话失败：未知角色 ${String(input?.role ?? '')}`);
    }
    const cwd = normalizeOptionalString(input.cwd);
    const targetPage = normalizeOptionalString(input.targetPage);
    const moduleId = normalizeOptionalString(input.moduleId);
    const reworkRefs = Array.isArray(input.reworkRefs)
      ? input.reworkRefs.map((s) => String(s ?? '').trim()).filter(Boolean)
      : undefined;
    const dispatchEpoch = normalizeOptionalEpoch(input.dispatchEpoch);
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.max(1, Math.floor(input.ttlMs))
        : this.defaultTtlMs;

    const prev = this.sessionsById.get(sessionId);
    if (prev) {
      this.tokensByJti.delete(prev.jti);
      this.markJtiRevoked(prev.jti);
    }

    const iat = Date.now();
    const exp = iat + ttlMs;
    const jti = crypto.randomBytes(16).toString('hex');
    const payload: SignedTokenPayload = {
      sid: sessionId,
      role,
      ...(cwd ? { cwd } : {}),
      ...(targetPage ? { targetPage } : {}),
      ...(moduleId ? { moduleId } : {}),
      ...(reworkRefs && reworkRefs.length ? { reworkRefs } : {}),
      ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
      iat,
      exp,
      jti,
    };

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = this.signPayloadB64(payloadB64).toString('base64url');
    const identityToken = `v1.${payloadB64}.${sigB64}`;

    const profile = ROLE_PROFILES[role];
    const record: RegisteredAgentIdentity = {
      sessionId,
      role,
      canonicalStage: profile.stage,
      canonicalStageRole: profile.canonicalStageRole,
      displayName: profile.displayName,
      ...(cwd ? { cwd } : {}),
      ...(targetPage ? { targetPage } : {}),
      ...(moduleId ? { moduleId } : {}),
      ...(reworkRefs && reworkRefs.length ? { reworkRefs } : {}),
      ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
      iat,
      exp,
      jti,
    };

    this.sessionsById.set(sessionId, record);
    this.tokensByJti.set(jti, record);
    return { identityToken, identity: { ...record } };
  }

  revokeSession(input: { sessionId?: string; identityToken?: string }): {
    revoked: boolean;
    revokedSessionId?: string;
    revokedJti?: string;
  } {
    let revoked = false;
    let revokedSessionId: string | undefined;
    let revokedJti: string | undefined;

    const token = normalizeOptionalString(input?.identityToken);
    if (token) {
      const parsed = this.verifySignedTokenStructure(token);
      if (parsed.ok) {
        const { jti, sid } = parsed.payload;
        if (this.tokensByJti.delete(jti)) {
          revoked = true;
        }
        this.markJtiRevoked(jti);
        revokedJti = jti;
        const active = this.sessionsById.get(sid);
        if (active && active.jti === jti) {
          this.sessionsById.delete(sid);
          revokedSessionId = sid;
          revoked = true;
        }
      }
    }

    const sid = normalizeOptionalString(input?.sessionId);
    if (sid) {
      const active = this.sessionsById.get(sid);
      if (active) {
        this.sessionsById.delete(sid);
        this.tokensByJti.delete(active.jti);
        this.markJtiRevoked(active.jti);
        revoked = true;
        revokedSessionId = sid;
        revokedJti = active.jti;
      }
    }

    return {
      revoked,
      ...(revokedSessionId ? { revokedSessionId } : {}),
      ...(revokedJti ? { revokedJti } : {}),
    };
  }

  getActiveSession(sessionId: string): RegisteredAgentIdentity | null {
    const sid = normalizeOptionalString(sessionId);
    if (!sid) return null;
    const rec = this.sessionsById.get(sid);
    if (!rec) return null;
    if (Date.now() > rec.exp) {
      this.sessionsById.delete(sid);
      this.tokensByJti.delete(rec.jti);
      return null;
    }
    return { ...rec };
  }

  resolveRequestIdentity(
    headers: HeaderBag | undefined | null,
    bodyRole?: unknown,
    opts?: { extraAllowedRoles?: readonly string[] },
  ): ResolvedRequestIdentity {
    const token = readHeaderValue(headers, 'x-eda-identity-token');
    const headerRole = readHeaderValue(headers, 'x-eda-agent-role');
    const headerSessionId = readHeaderValue(headers, 'x-eda-session-id');
    const headerModuleId = readHeaderValue(headers, 'x-eda-module-id');
    const headerReworkRefsRaw = readHeaderValue(headers, 'x-eda-rework-refs');
    const headerReworkRefs = headerReworkRefsRaw
      ? headerReworkRefsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const headerDispatchEpochRaw = readHeaderValue(headers, 'x-eda-dispatch-epoch');
    const headerCaller = readHeaderValue(headers, 'x-eda-caller')?.toLowerCase();
    const headerControlSecret = readHeaderValue(headers, 'x-eda-control-secret');
    const rawBodyRole = normalizeOptionalString(bodyRole);

    const extraRoleSet = opts?.extraAllowedRoles?.length
      ? new Set(opts.extraAllowedRoles.map((r) => r.trim().toLowerCase()).filter(Boolean))
      : null;
    const parseRole = (raw: string | undefined): string | null => {
      if (!raw) return null;
      const canonical = canonicalizeRole(raw);
      if (canonical) return canonical;
      const lower = raw.trim().toLowerCase();
      if (extraRoleSet && extraRoleSet.has(lower)) return lower;
      return null;
    };

    // 1. Signed token verification (highest authority)
    if (token) {
      const verified = this.verifySignedTokenStructure(token);
      if (!verified.ok) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity_token',
          error: verified.error,
        };
      }
      const { payload } = verified;
      if (Date.now() > payload.exp) {
        this.tokensByJti.delete(payload.jti);
        const cur = this.sessionsById.get(payload.sid);
        if (cur && cur.jti === payload.jti) {
          this.sessionsById.delete(payload.sid);
        }
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity_token',
          error: '身份令牌已过期，请由主控面重新签发会话凭证',
        };
      }
      if (this.revokedJtis.has(payload.jti)) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity_token',
          error: '身份令牌已被撤销，禁止继续使用',
        };
      }
      const activeRecord = this.tokensByJti.get(payload.jti);
      if (!activeRecord || activeRecord.sessionId !== payload.sid || activeRecord.role !== payload.role) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity_token',
          error: '身份令牌不在当前守护进程活跃登记表中',
        };
      }

      if (headerRole !== undefined) {
        const canonicalHeader = canonicalizeRole(headerRole);
        if (!canonicalHeader || canonicalHeader !== activeRecord.role) {
          return {
            ok: false,
            status: 403,
            code: 'role_spoof_detected',
            error: `身份冒充拦截：签名令牌角色 (${activeRecord.role}) 与 x-eda-agent-role (${headerRole}) 不一致`,
          };
        }
      }
      if (rawBodyRole !== undefined) {
        const canonicalBody = canonicalizeRole(rawBodyRole);
        if (!canonicalBody || canonicalBody !== activeRecord.role) {
          return {
            ok: false,
            status: 403,
            code: 'role_spoof_detected',
            error: `身份冒充拦截：签名令牌角色 (${activeRecord.role}) 与请求体 role (${rawBodyRole}) 不一致`,
          };
        }
      }
      if (headerSessionId !== undefined && headerSessionId !== activeRecord.sessionId) {
        return {
          ok: false,
          status: 403,
          code: 'role_spoof_detected',
          error: `身份冒充拦截：签名令牌会话 (${activeRecord.sessionId}) 与 x-eda-session-id (${headerSessionId}) 不一致`,
        };
      }

      return {
        ok: true,
        authMode: 'signed_token',
        verified: true,
        identity: { ...activeRecord },
      };
    }

    // 2. Registered session downgrade / token-omission detection
    if (headerSessionId) {
      const activeSession = this.getActiveSession(headerSessionId);
      if (activeSession) {
        return {
          ok: false,
          status: 403,
          code: 'role_spoof_detected',
          error: '已登记会话必须携带签名身份令牌 x-eda-identity-token',
        };
      }
    }

    // 3. Unregistered role header / body.role fallback (backwards compatible)
    if (headerRole !== undefined || rawBodyRole !== undefined) {
      const parsedHeader = parseRole(headerRole);
      const parsedBody = parseRole(rawBodyRole);
      if (headerRole !== undefined && rawBodyRole !== undefined) {
        if (
          (parsedHeader && parsedBody && parsedHeader !== parsedBody) ||
          (parsedHeader && !parsedBody) ||
          (!parsedHeader && parsedBody)
        ) {
          return {
            ok: false,
            status: 403,
            code: 'role_spoof_detected',
            error: `身份冒充拦截：x-eda-agent-role (${headerRole}) 与请求体 role (${rawBodyRole}) 不一致`,
          };
        }
      }
      const effectiveRole = parsedHeader ?? parsedBody;
      if (!effectiveRole) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_agent_role',
          error: `非法 Agent 角色声明: ${headerRole ?? rawBodyRole ?? 'unknown'}`,
        };
      }
      const canonical = canonicalizeRole(effectiveRole);
      const profile = canonical ? ROLE_PROFILES[canonical] : null;
      const dispatchEpoch = normalizeOptionalEpoch(headerDispatchEpochRaw);
      return {
        ok: true,
        authMode: 'role_header',
        verified: false,
        identity: {
          role: effectiveRole,
          canonicalStage: profile?.stage ?? null,
          canonicalStageRole: profile?.canonicalStageRole ?? null,
          displayName: profile?.displayName ?? null,
          ...(headerSessionId ? { sessionId: headerSessionId } : {}),
          ...(headerModuleId ? { moduleId: headerModuleId } : {}),
          ...(headerReworkRefs && headerReworkRefs.length ? { reworkRefs: headerReworkRefs } : {}),
          ...(dispatchEpoch !== undefined ? { dispatchEpoch } : {}),
        },
      };
    }

    // 4. Human control-plane UI bypass or anonymous local request
    if (headerCaller === 'human_ui' && this.verifyControlSecret(headerControlSecret)) {
      return {
        ok: true,
        authMode: 'human_ui',
        verified: true,
        identity: null,
      };
    }

    return {
      ok: true,
      authMode: 'anonymous',
      verified: false,
      identity: null,
    };
  }

  authorizeEndpoint(resolved: ResolvedRequestIdentity, policy: EndpointAuthPolicy): EndpointAuthResult {
    if (!resolved.ok) {
      return resolved;
    }
    if (resolved.authMode === 'human_ui') {
      return { ok: true };
    }
    if (resolved.authMode === 'anonymous') {
      if (policy.requireIdentityAlways || policy.strictMode) {
        return {
          ok: false,
          status: 403,
          code: 'missing_agent_identity',
          error: `权限拒绝：${policy.endpoint ?? '当前接口'} 要求提供有效 Agent 身份凭证 (x-eda-identity-token / role)`,
        };
      }
      return { ok: true };
    }
    if (policy.strictMode && !resolved.verified) {
      return {
        ok: false,
        status: 403,
        code: 'missing_agent_identity',
        error: `权限拒绝：strict 模式下 ${policy.endpoint ?? '当前接口'} 必须携带签名身份令牌 x-eda-identity-token 或受控 human_ui 密钥，禁止仅凭未签名 role 声明访问`,
      };
    }

    const identity = resolved.identity;
    if (!identity) {
      return { ok: true };
    }

    if (!policy.allowedRoles.includes(identity.role)) {
      return {
        ok: false,
        status: 403,
        code: 'role_forbidden',
        error: `权限拒绝：${policy.endpoint ?? '当前接口'} 仅允许 [${policy.allowedRoles.join(', ')}] 角色调用，当前角色=${identity.role}`,
      };
    }

    if (identity.role === 'pcb_layout') {
      const boundModule = normalizeOptionalString(identity.moduleId);
      const targetModule = normalizeOptionalString(policy.moduleId);
      if (boundModule && targetModule && targetModule !== boundModule) {
        return {
          ok: false,
          status: 403,
          code: 'module_scope_violation',
          error: `工单作用域越界拦截：当前 pcb_layout 会话仅授权模块 ${boundModule}，禁止访问模块 ${targetModule}`,
        };
      }
      if (
        typeof identity.dispatchEpoch === 'number' &&
        typeof policy.dispatchEpoch === 'number' &&
        policy.dispatchEpoch !== identity.dispatchEpoch
      ) {
        return {
          ok: false,
          status: 403,
          code: 'module_scope_violation',
          error: `工单轮次越界拦截：当前 pcb_layout 会话绑定 dispatchEpoch=${identity.dispatchEpoch}，禁止操作 dispatchEpoch=${policy.dispatchEpoch}`,
        };
      }
    }

    return { ok: true };
  }

  clear(): void {
    this.sessionsById.clear();
    this.tokensByJti.clear();
    this.revokedJtis.clear();
  }
}
