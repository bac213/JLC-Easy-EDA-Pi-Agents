import { execSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const releaseDir = path.join(rootDir, 'release');
const agentReleaseDir = path.join(releaseDir, 'agent');

await fs.rm(releaseDir, { recursive: true, force: true });
await fs.mkdir(path.join(releaseDir, 'ext'), { recursive: true });
await fs.mkdir(path.join(releaseDir, 'scripts'), { recursive: true });

// 1. Deploy standalone agent-daemon with production dependencies (including bundled @earendil-works/pi-coding-agent)
execSync(
  `pnpm --filter @eda-pi/agent-daemon deploy --prod --legacy "${agentReleaseDir}"`,
  { cwd: rootDir, stdio: 'inherit' },
);

// 2. Create isolated pi-home directory inside the standalone bundle
await fs.mkdir(path.join(agentReleaseDir, 'pi-home'), { recursive: true });

// 3. Copy compiled web-ui static assets into release/agent/web-ui
await fs.cp(
  path.join(rootDir, 'packages', 'web-ui', 'dist'),
  path.join(agentReleaseDir, 'web-ui'),
  { recursive: true },
);

// 4. Copy compiled .eext to relative path ./ext/eda-pi-bridge.eext
await fs.copyFile(
  path.join(rootDir, 'packages', 'eext-shell', 'build', 'dist', 'eda-pi-bridge.eext'),
  path.join(releaseDir, 'ext', 'eda-pi-bridge.eext'),
);

// 5. Copy protocol register script & create one-click launcher
await fs.copyFile(
  path.join(rootDir, 'scripts', 'register-protocol.ps1'),
  path.join(releaseDir, 'scripts', 'register-protocol.ps1'),
);

await fs.writeFile(
  path.join(releaseDir, 'start-eda-pi.ps1'),
  `$env:EDA_PI_HOME = Join-Path $PSScriptRoot "agent\\pi-home"\nnode (Join-Path $PSScriptRoot "agent\\dist\\index.js")\n`,
  'utf-8',
);

const rootPkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf-8'));
const daemonPkg = JSON.parse(
  await fs.readFile(path.join(rootDir, 'packages', 'agent-daemon', 'package.json'), 'utf-8'),
);

// 6. Write unified release manifest.json
await fs.writeFile(
  path.join(releaseDir, 'manifest.json'),
  JSON.stringify(
    {
      name: 'eda-pi-agent',
      version: rootPkg.version,
      shellVersion: rootPkg.version,
      protocolVersion: '1.0.0',
      bundledPiPackage: '@earendil-works/pi-coding-agent',
      bundledPiVersion: daemonPkg.dependencies['@earendil-works/pi-coding-agent'],
      eextRelativePath: './ext/eda-pi-bridge.eext',
      piHomeRelativePath: './agent/pi-home',
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ),
);

console.log(`[bundle-release] Standalone release package (with bundled Pi) ready at ${releaseDir}`);
