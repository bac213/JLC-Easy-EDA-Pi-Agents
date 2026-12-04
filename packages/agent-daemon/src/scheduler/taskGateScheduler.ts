import fs from 'node:fs/promises';
import path from 'node:path';
import {
  type CircuitYaml,
  type DecisionRequest,
  type PlanTask,
  type PlanYaml,
  type SessionNode,
  stringifyCircuitYaml,
  stringifyPlanYaml,
} from '@eda-pi/protocol';

const SELECTION_ACTIVE_STATES = new Set<PlanTask['status']>([
  'selecting',
  'waiting_user',
  'selection_review',
]);

export interface GateCheckResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Enforces the Task Gate Pipeline rules in code:
 * 1. At most 1 active selection sub-session at any time.
 * 2. At most 2 total active sub-sessions (1 scripting + 1 selecting pipeline).
 * 3. All upstream `depends_on` tasks must satisfy their `gate_mode`.
 */
export class TaskGateScheduler {
  private workspaceDir: string;
  private plan: PlanYaml | null = null;
  private sessions = new Map<string, SessionNode>();
  private mainSessionId = 'main-orchestrator';

  constructor(workspaceDir: string) {
    this.workspaceDir = workspaceDir;
    this.sessions.set(this.mainSessionId, {
      id: this.mainSessionId,
      parentId: null,
      role: 'orchestrator',
      title: '编排主会话',
      status: 'idle',
      messages: [
        {
          id: 'welcome-1',
          role: 'assistant',
          content:
            '欢迎使用 EDA-Pi-Agent。请告诉我你的硬件需求，我将先帮你拆解模块并生成任务门禁表（T1 / T2 / T3），然后按门禁逐步推进选型与脚本施工。',
          timestamp: new Date().toISOString(),
        },
      ],
    });
  }

  getPlan(): PlanYaml | null {
    return this.plan;
  }

  getSessions(): SessionNode[] {
    return Array.from(this.sessions.values());
  }

  getSession(sessionId: string): SessionNode | undefined {
    return this.sessions.get(sessionId);
  }

  async setPlan(plan: PlanYaml): Promise<void> {
    this.plan = plan;
    const dir = path.join(this.workspaceDir, '.eda-agent');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'plan.yaml'), stringifyPlanYaml(plan), 'utf-8');
  }

  private getActiveSubsessions(): SessionNode[] {
    return Array.from(this.sessions.values()).filter(
      (s) =>
        s.parentId !== null &&
        (s.status === 'running' || s.status === 'waiting_user' || s.status === 'review_ready'),
    );
  }

  canDispatchSelection(taskId: string): GateCheckResult {
    if (!this.plan) {
      return { allowed: false, reason: '尚未生成任务门禁表 (plan.yaml)' };
    }
    const task = this.plan.tasks.find((t) => t.id === taskId);
    if (!task) {
      return { allowed: false, reason: `未找到任务 ${taskId}` };
    }
    if (task.status !== 'pending') {
      return { allowed: false, reason: `任务 ${taskId} 当前状态为 ${task.status}，不可重复开启选型` };
    }

    // Hard Gate 1: max 1 active selection sub-session
    const activeSelection = this.plan.tasks.find((t) => SELECTION_ACTIVE_STATES.has(t.status));
    if (activeSelection) {
      return {
        allowed: false,
        reason: `门禁拦截：已有活跃的选型子会话 (${activeSelection.id}: ${activeSelection.title})。请先完成并锁定当前选型，再开启下一个模块以防方案变动导致连锁返工。`,
      };
    }

    // Hard Gate 2: max 2 total active sub-sessions
    const activeSubs = this.getActiveSubsessions();
    if (activeSubs.length >= 2) {
      return {
        allowed: false,
        reason: `门禁拦截：当前活跃子会话已达上限 (${activeSubs.length}/2)。`,
      };
    }

    // Hard Gate 3: check upstream dependencies
    for (const depId of task.depends_on) {
      const dep = this.plan.tasks.find((t) => t.id === depId);
      if (!dep) {
        return { allowed: false, reason: `前置依赖任务 ${depId} 不存在` };
      }
      if (task.gate_mode === 'after_completed' && dep.status !== 'completed') {
        return {
          allowed: false,
          reason: `门禁拦截：任务 ${taskId} 要求前置任务 ${depId} 完全施工完成后再开启（当前状态：${dep.status}）。`,
        };
      }
      if (
        task.gate_mode === 'after_selection_locked' &&
        dep.status !== 'selection_locked' &&
        dep.status !== 'scripting' &&
        dep.status !== 'completed'
      ) {
        return {
          allowed: false,
          reason: `门禁拦截：任务 ${taskId} 要求前置任务 ${depId} 先完成选型锁定（当前状态：${dep.status}）。`,
        };
      }
    }

    return { allowed: true };
  }

  dispatchSelectionSession(taskId: string): { ok: boolean; session?: SessionNode; error?: string } {
    const check = this.canDispatchSelection(taskId);
    if (!check.allowed || !this.plan) {
      return { ok: false, error: check.reason };
    }
    const task = this.plan.tasks.find((t) => t.id === taskId)!;
    task.status = 'selecting';

    const sessionId = `sel-${task.id}-${Date.now()}`;
    const session: SessionNode = {
      id: sessionId,
      parentId: this.mainSessionId,
      role: 'selection',
      taskId: task.id,
      title: `[选型] ${task.id}: ${task.title}`,
      status: 'running',
      messages: [
        {
          id: `init-${sessionId}`,
          role: 'system',
          content: `任务范围：${task.in_scope.join('；')}\n明确排除：${task.out_of_scope.join('；') || '无'}`,
          timestamp: new Date().toISOString(),
        },
      ],
    };
    this.sessions.set(sessionId, session);
    return { ok: true, session };
  }

  raiseUserDecision(decision: DecisionRequest): void {
    const session = this.sessions.get(decision.sessionId);
    if (!session) return;
    session.status = 'waiting_user';
    session.pendingDecision = decision;

    const task = this.plan?.tasks.find((t) => t.id === decision.taskId);
    if (task) {
      task.status = 'waiting_user';
    }
  }

  resolveUserDecision(
    sessionId: string,
    selectedOptionId?: string,
    customInstruction?: string,
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.pendingDecision) return;

    const chosen = session.pendingDecision.options.find((o) => o.id === selectedOptionId);
    const replyText = customInstruction
      ? `[人工拍板] ${chosen ? `${chosen.label} — ` : ''}${customInstruction}`
      : `[人工拍板] 选择方案：${chosen?.label ?? selectedOptionId}`;

    session.messages.push({
      id: `dec-${Date.now()}`,
      role: 'user',
      content: replyText,
      timestamp: new Date().toISOString(),
    });
    const task = this.plan?.tasks.find((t) => t.id === session.taskId);
    if (task && task.status === 'waiting_user') {
      task.status = session.role === 'selection' ? 'selecting' : 'scripting';
    }
    session.pendingDecision = undefined;
    session.status = 'running';
  }

  async submitSelectionPacket(
    sessionId: string,
    circuit: CircuitYaml,
    evidenceMarkdown: string,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !session.taskId) return;

    const modDir = path.join(this.workspaceDir, '.eda-agent', 'modules', circuit.task_id);
    await fs.mkdir(modDir, { recursive: true });
    await fs.writeFile(path.join(modDir, 'circuit.yaml'), stringifyCircuitYaml(circuit), 'utf-8');
    await fs.writeFile(path.join(modDir, 'evidence.md'), evidenceMarkdown, 'utf-8');

    session.status = 'review_ready';
    const task = this.plan?.tasks.find((t) => t.id === session.taskId);
    if (task) {
      task.status = 'selection_review';
    }
  }

  approveSelectionAndDispatchScript(taskId: string): {
    ok: boolean;
    session?: SessionNode;
    error?: string;
  } {
    if (!this.plan) return { ok: false, error: '无任务门禁表' };
    const task = this.plan.tasks.find((t) => t.id === taskId);
    if (!task) return { ok: false, error: `未找到任务 ${taskId}` };

    task.status = 'scripting';
    for (const s of this.sessions.values()) {
      if (s.taskId === taskId && s.role === 'selection') {
        s.status = 'completed';
      }
    }

    const sessionId = `scr-${task.id}-${Date.now()}`;
    const session: SessionNode = {
      id: sessionId,
      parentId: this.mainSessionId,
      role: 'script',
      taskId: task.id,
      title: `[脚本] ${task.id}: ${task.title}`,
      status: 'running',
      messages: [
        {
          id: `init-${sessionId}`,
          role: 'assistant',
          content: `已收到 ${task.id} 锁定的 circuit.yaml，准备通过 .eext 桥接将器件摆放到指定画布区域并连线。`,
          timestamp: new Date().toISOString(),
        },
      ],
    };
    this.sessions.set(sessionId, session);
    return { ok: true, session };
  }

  appendUserMessage(sessionId: string, content: string): SessionNode | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    session.messages.push({
      id: `msg-${Date.now()}`,
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
    });
    return session;
  }
}
