import type { CliSessionInfo } from '../bridge/cliTransport.js';

export interface PcbGuiCli {
  callCliCommand(path: string, input?: Record<string, unknown>, timeout?: number): Promise<unknown>;
}

/**
 * List live non-headless EasyEDA Pro GUI sessions available for PCB operations.
 */
export async function listPcbGuiSessions(cli: PcbGuiCli): Promise<Array<{ id: string; title: string }>> {
  const list = (await cli.callCliCommand('session.list', {}, 6000)) as CliSessionInfo[];
  return list
    .filter((s) => s.status === 'alive' && s.headless === false && s.sessionId)
    .map((s) => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
}
