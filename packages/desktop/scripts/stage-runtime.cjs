const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async ({ appOutDir, electronPlatformName }) => {
  if (electronPlatformName !== process.platform) {
    throw new Error('Build the installer on its target OS so the bundled services use matching native dependencies.');
  }

  const repo = path.resolve(__dirname, '..', '..', '..');
  const agent = path.join(repo, 'packages', 'agent-daemon');
  const protocol = path.join(repo, 'packages', 'protocol');
  const runtime = path.join(appOutDir, 'resources', 'runtime');
  const agentOut = path.join(runtime, 'agent');
  const pinionOut = path.join(runtime, 'pinion');
  const bunName = process.platform === 'win32' ? 'bun.exe' : 'bun';

  for (const file of [
    path.join(agentOut, 'dist', 'index.js'),
    path.join(protocol, 'dist', 'index.js'),
    path.join(pinionOut, 'server.js'),
    path.join(runtime, 'bun', bunName),
  ]) {
    await fs.access(file).catch(() => {
      throw new Error('Missing installer input: ' + file);
    });
  }
  await fs.cp(path.join(repo, 'release', 'pinion', 'node_modules'), path.join(pinionOut, 'node_modules'), {
    recursive: true,
    dereference: true,
  });

  const installedProtocol = path.join(agentOut, 'protocol');
  await fs.mkdir(installedProtocol, { recursive: true });
  await fs.copyFile(path.join(protocol, 'package.json'), path.join(installedProtocol, 'package.json'));
  await fs.cp(path.join(protocol, 'dist'), path.join(installedProtocol, 'dist'), { recursive: true });

  const manifest = JSON.parse(await fs.readFile(path.join(agent, 'package.json'), 'utf8'));
  const dependencies = {};
  for (const name of Object.keys(manifest.dependencies)) {
    if (name === '@eda-pi/protocol') {
      dependencies[name] = 'file:./protocol';
    } else {
      const metadata = await fs.readFile(path.join(agent, 'node_modules', name, 'package.json'), 'utf8');
      dependencies[name] = JSON.parse(metadata).version;
    }
  }
  await fs.writeFile(path.join(agentOut, 'package.json'), JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    type: manifest.type,
    private: true,
    dependencies,
  }, null, 2) + '\n');

  // Install a standalone, relocatable tree without linking to the workspace store.
  const args = ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-package-lock', '--install-links', '--no-bin-links'];
  const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const commandArgs = process.platform === 'win32' ? ['/d', '/c', 'npm', ...args] : args;
  execFileSync(command, commandArgs, { cwd: agentOut, stdio: 'inherit', windowsHide: true });
};
