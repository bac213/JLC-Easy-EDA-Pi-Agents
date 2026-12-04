#!/usr/bin/env node
import process from 'node:process';
import { startDaemon } from './server.js';

const workspaceDir = process.env.EDA_AGENT_WORKSPACE ?? process.cwd();
const args = process.argv.slice(2);
const autoOpenBrowser = args.some(
  (a) => a === '--open' || a.startsWith('eda-pi://'),
);

startDaemon({ workspaceDir, autoOpenBrowser }).catch((err) => {
  console.error('[agent-daemon] Failed to start:', err);
  process.exit(1);
});
