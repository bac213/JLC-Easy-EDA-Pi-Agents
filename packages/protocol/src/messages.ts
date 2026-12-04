import type {
  ChatMessage,
  DecisionRequest,
  PlanYaml,
  SessionNode,
} from './schemas.js';

export type EdaDocumentType = 'home' | 'sch' | 'pcb' | 'unknown';

export interface EdaContextInfo {
  connected: boolean;
  projectName?: string;
  documentType: EdaDocumentType;
  edaVersion?: string;
  shellVersion?: string;
}

// --- Channel 1: eext-shell <-> agent-daemon (/ws/eext) ---

export interface EextHandshakeMsg {
  type: 'handshake';
  shellVersion: string;
  protocolVersion: string;
  edaVersion?: string;
  projectName?: string;
  documentType?: EdaDocumentType;
}

export interface EextHandshakeAckMsg {
  type: 'handshake_ack';
  ok: boolean;
  daemonVersion: string;
  expectedShellVersion: string;
  needsShellUpdate: boolean;
  eextRelativePath: string;
  uiUrl: string;
}

export interface EdaRpcRequestMsg {
  type: 'eda_rpc_request';
  id: string;
  methodPath: string;
  args: unknown[];
  timeoutMs?: number;
}

export interface EdaRpcResponseMsg {
  type: 'eda_rpc_response';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface EdaContextUpdateMsg {
  type: 'eda_context_update';
  projectName?: string;
  documentType: EdaDocumentType;
}

export interface EextOpenBrowserMsg {
  type: 'open_browser';
}

export type EextToDaemonMessage =
  | EextHandshakeMsg
  | EdaRpcResponseMsg
  | EdaContextUpdateMsg
  | EextOpenBrowserMsg;

export type DaemonToEextMessage = EextHandshakeAckMsg | EdaRpcRequestMsg;

// --- Channel 2: web-ui <-> agent-daemon (/ws/ui) ---

export interface StateSnapshotMsg {
  type: 'state_snapshot';
  daemonVersion: string;
  expectedShellVersion: string;
  needsShellUpdate: boolean;
  eextRelativePath: string;
  edaContext: EdaContextInfo;
  plan: PlanYaml | null;
  sessions: SessionNode[];
}

export interface SessionMessageDeltaMsg {
  type: 'session_message';
  sessionId: string;
  message: ChatMessage;
}

export interface DecisionPromptMsg {
  type: 'decision_prompt';
  decision: DecisionRequest;
}

export type DaemonToUiMessage =
  | StateSnapshotMsg
  | SessionMessageDeltaMsg
  | DecisionPromptMsg;

export type UiToDaemonMessage =
  | { type: 'send_message'; sessionId: string; content: string }
  | {
      type: 'resolve_decision';
      decisionId: string;
      sessionId: string;
      selectedOptionId?: string;
      customInstruction?: string;
    }
  | { type: 'approve_selection'; taskId: string }
  | { type: 'check_update' };
