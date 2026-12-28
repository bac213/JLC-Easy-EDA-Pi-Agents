// Extracted from src/server.ts
import type http from 'node:http';
import type { WebSocket } from 'ws';
import type { TaskGateScheduler } from '../scheduler/taskGateScheduler.js';
import type { EdaBridge } from '../bridge/edaBridge.js';
import { WebSocketServer } from 'ws';
import type { UiToDaemonMessage } from '@eda-pi/protocol';

export interface AttachWsOptions {
  server: http.Server;
  bridge: EdaBridge;
  scheduler: TaskGateScheduler;
  uiClients: Set<WebSocket>;
  getBoundPort: () => number;
  broadcastState: () => void;
}

export function attachWebSocketServer(opts: AttachWsOptions): WebSocketServer {
  const { server, bridge, scheduler, uiClients, getBoundPort, broadcastState } = opts;
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (urlPath !== '/ws/eext' && urlPath !== '/ws/ui') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (urlPath === '/ws/eext') {
        bridge.attachSocket(ws, `http://127.0.0.1:${getBoundPort()}/`);
        return;
      }

      uiClients.add(ws);
      broadcastState();

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as UiToDaemonMessage;
          if (msg.type === 'send_message') {
            scheduler.appendUserMessage(msg.sessionId, msg.content);
            broadcastState();
          } else if (msg.type === 'resolve_decision') {
            scheduler.resolveUserDecision(
              msg.sessionId,
              msg.selectedOptionId,
              msg.customInstruction,
            );
            broadcastState();
          } else if (msg.type === 'approve_selection') {
            scheduler.approveSelectionAndDispatchScript(msg.taskId);
            broadcastState();
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        uiClients.delete(ws);
      });
    });
  });
  return wss;
}
