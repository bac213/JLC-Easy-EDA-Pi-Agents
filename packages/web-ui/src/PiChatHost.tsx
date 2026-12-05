import { useEffect, useRef } from 'react';
import { Agent } from '@earendil-works/pi-agent-core';
import { getModel } from '@earendil-works/pi-ai';
import {
  ApiKeyPromptDialog,
  ApiKeysTab,
  AppStorage,
  ChatPanel,
  CustomProvidersStore,
  IndexedDBStorageBackend,
  ModelSelector,
  ProviderKeysStore,
  ProvidersModelsTab,
  ProxyTab,
  SessionsStore,
  SettingsDialog,
  SettingsStore,
  defaultConvertToLlm,
  setAppStorage,
} from '@earendil-works/pi-web-ui';
import type { AgentRole } from '@eda-pi/protocol';

let storageReady = false;

function ensurePiStorage(): void {
  if (storageReady) return;
  const settings = new SettingsStore();
  const providerKeys = new ProviderKeysStore();
  const sessions = new SessionsStore();
  const customProviders = new CustomProvidersStore();

  const backend = new IndexedDBStorageBackend({
    dbName: 'eda-pi-agent-web-ui',
    version: 1,
    stores: [
      settings.getConfig(),
      providerKeys.getConfig(),
      sessions.getConfig(),
      SessionsStore.getMetadataConfig(),
      customProviders.getConfig(),
    ],
  });

  settings.setBackend(backend);
  providerKeys.setBackend(backend);
  sessions.setBackend(backend);
  customProviders.setBackend(backend);

  const storage = new AppStorage(settings, providerKeys, sessions, customProviders, backend);
  setAppStorage(storage);
  storageReady = true;
}

const ROLE_PROMPTS: Record<AgentRole, string> = {
  orchestrator:
    '你是 EDA-Pi-Agent 的【编排主会话】。负责拆解硬件需求、输出任务门禁表（T1/T2/T3，含范围边界与前置依赖）、严格克制选型并发（每次最多 1 个选型子会话），并验收选型回传包后派发脚本子会话。',
  selection:
    '你是 EDA-Pi-Agent 的【选型子会话】。负责单模块芯片选型、核对 Datasheet 电气参数与立创库封装、输出 circuit.yaml 与 evidence.md。发现原计划有硬伤时直接向用户请求拍板。',
  script:
    '你是 EDA-Pi-Agent 的【脚本子会话】。严格按已锁定的 circuit.yaml 将器件摆放到指定画布区域并连线，不擅自更改选型。',
  audit:
    '你是 EDA-Pi-Agent 的【审图审计会话】。负责图页完工整理与全工程复核（出页归位、刚体版面重排、栅格对齐、DRC 与蓝图全图对账），严禁破坏电路拓扑。',
};

const agentCache = new Map<string, Agent>();

function getOrCreateAgent(sessionId: string, role: AgentRole): Agent {
  const existing = agentCache.get(sessionId);
  if (existing) return existing;

  const agent = new Agent({
    initialState: {
      systemPrompt: ROLE_PROMPTS[role],
      model: getModel('openai', 'gpt-4o-mini') as never,
      thinkingLevel: 'off',
      messages: [],
      tools: [],
    },
    convertToLlm: defaultConvertToLlm,
  });
  agentCache.set(sessionId, agent);
  return agent;
}

export function openPiSettings(): void {
  ensurePiStorage();
  void SettingsDialog.open([new ApiKeysTab(), new ProvidersModelsTab(), new ProxyTab()]);
}

export interface PiChatHostProps {
  sessionId: string;
  role: AgentRole;
}

export function PiChatHost({ sessionId, role }: PiChatHostProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<ChatPanel | null>(null);

  useEffect(() => {
    ensurePiStorage();
    const container = containerRef.current;
    if (!container) return;

    if (!panelRef.current) {
      const panel = new ChatPanel();
      panel.style.display = 'block';
      panel.style.width = '100%';
      panel.style.height = '100%';
      container.innerHTML = '';
      container.appendChild(panel);
      panelRef.current = panel;
    }

    const agent = getOrCreateAgent(sessionId, role);
    void panelRef.current.setAgent(agent, {
      onApiKeyRequired: (provider) => ApiKeyPromptDialog.prompt(provider),
      onModelSelect: () => {
        void ModelSelector.open(agent.state.model, (model) => {
          agent.state.model = model;
        });
      },
    });
  }, [sessionId, role]);

  return (
    <div
      ref={containerRef}
      style={{
        flex: 1,
        minHeight: 0,
        width: '100%',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}
    />
  );
}
