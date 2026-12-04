import { useEffect, useRef, useState } from 'react';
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
  SessionListDialog,
  SessionsStore,
  SettingsDialog,
  SettingsStore,
  createExtractDocumentTool,
  createJavaScriptReplTool,
  defaultConvertToLlm,
  getAppStorage,
  setAppStorage,
} from '@earendil-works/pi-web-ui';
import type { DaemonToUiMessage, StateSnapshotMsg } from '@eda-pi/protocol';

let storageInitialized = false;

function initStorage(): AppStorage {
  if (storageInitialized) {
    return getAppStorage();
  }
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
  storageInitialized = true;
  return storage;
}

function createFreshAgent(): Agent {
  return new Agent({
    initialState: {
      systemPrompt:
        'You are EDA Pi Agent, an assistant for EasyEDA Pro hardware design, schematic/PCB planning, and datasheet analysis.',
      model: getModel('openai', 'gpt-4o-mini') as never,
      thinkingLevel: 'off',
      messages: [],
      tools: [],
    },
    convertToLlm: defaultConvertToLlm,
  });
}

export function App() {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<ChatPanel | null>(null);
  const agentRef = useRef<Agent | null>(null);
  const [edaConnected, setEdaConnected] = useState(false);

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/ui`);
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as DaemonToUiMessage;
        if (msg.type === 'state_snapshot') {
          setEdaConnected((msg as StateSnapshotMsg).edaContext.connected);
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, []);

  const mountAgent = async (agent: Agent) => {
    agentRef.current = agent;
    const panel = panelRef.current;
    if (!panel) return;

    await panel.setAgent(agent, {
      onApiKeyRequired: (provider) => ApiKeyPromptDialog.prompt(provider),
      onModelSelect: () => {
        void ModelSelector.open(agent.state.model, (model) => {
          agent.state.model = model;
        });
      },
      toolsFactory: (_ag, _iface, _artifactsPanel, runtimeProvidersFactory) => {
        const repl = createJavaScriptReplTool();
        repl.runtimeProvidersFactory = runtimeProvidersFactory;
        const extract = createExtractDocumentTool();
        return [repl, extract];
      },
    });
  };

  useEffect(() => {
    initStorage();
    const host = hostRef.current;
    if (!host) return;

    if (!panelRef.current) {
      const panel = new ChatPanel();
      panel.style.display = 'block';
      panel.style.width = '100%';
      panel.style.height = '100%';
      host.innerHTML = '';
      host.appendChild(panel);
      panelRef.current = panel;
    }

    if (!agentRef.current) {
      void mountAgent(createFreshAgent());
    }
  }, []);

  const handleOpenSessions = () => {
    void SessionListDialog.open(async (sessionId) => {
      const storage = initStorage();
      const data = await storage.sessions.loadSession(sessionId);
      if (!data) return;
      const agent = createFreshAgent();
      agent.state.messages = data.messages;
      if (data.model) agent.state.model = data.model;
      await mountAgent(agent);
    });
  };

  const handleNewSession = () => {
    void mountAgent(createFreshAgent());
  };

  const handleOpenSettings = () => {
    initStorage();
    void SettingsDialog.open([new ApiKeysTab(), new ProvidersModelsTab(), new ProxyTab()]);
  };

  return (
    <div className="h-screen w-screen flex flex-col bg-background text-foreground overflow-hidden">
      <header className="h-11 px-3 border-b border-border flex items-center justify-between shrink-0 text-sm">
        <div className="flex items-center gap-3">
          <span className="font-semibold">EDA Pi Agent</span>
          <span className="text-xs px-2 py-0.5 rounded-full border border-border text-muted-foreground">
            {edaConnected ? '● EasyEDA 已连接' : '○ 等待 EasyEDA 桥接'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="px-2.5 py-1 text-xs rounded-md border border-border hover:bg-muted cursor-pointer"
            onClick={handleNewSession}
          >
            新会话
          </button>
          <button
            className="px-2.5 py-1 text-xs rounded-md border border-border hover:bg-muted cursor-pointer"
            onClick={handleOpenSessions}
          >
            历史会话
          </button>
          <button
            className="px-2.5 py-1 text-xs rounded-md border border-border hover:bg-muted cursor-pointer"
            onClick={handleOpenSettings}
          >
            设置
          </button>
        </div>
      </header>
      <div ref={hostRef} className="flex-1 min-h-0 w-full overflow-hidden" />
    </div>
  );
}
