// `npm run setup`: installs the native host for the current user. Safe to run again.
// It does not load the extension or register the MCP server; it prints how to do both.
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configPath, dir, logDir, rulesPath } from '../shared/paths.js';
import { HOST_NAME } from '../shared/protocol.js';
import { builtExtension, builtHost, builtServer, extensionId, hostManifest, installedHost, launcher } from './lib.js';

if (process.platform !== 'darwin') {
  console.error('web-hands supports macOS only for now.');
  process.exit(1);
}

mkdirSync(logDir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);

copyFileSync(builtHost, installedHost);
// Earlier versions had one socket here for one Chrome profile. Hosts now keep theirs in hosts/.
rmSync(join(dir, 'host.sock'), { force: true });

// A first rules file: no site is allowed until you say so. An existing file is never touched.
if (!existsSync(rulesPath)) writeFileSync(rulesPath, JSON.stringify({ default: 'ask', sites: {} }, null, 2) + '\n', { mode: 0o600 });
// And the settings for the activity log: keep 30 days, and record how much was typed but not what.
if (!existsSync(configPath)) writeFileSync(configPath, JSON.stringify({ keepDays: 30, logText: false }, null, 2) + '\n', { mode: 0o600 });

// Chrome starts the host without your shell's PATH, so the launcher names this Node by full path.
writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${installedHost}"\n`);
chmodSync(launcher, 0o755);

const id = extensionId();
mkdirSync(dirname(hostManifest), { recursive: true });
writeFileSync(
  hostManifest,
  JSON.stringify(
    {
      name: HOST_NAME,
      description: 'web-hands native host',
      path: launcher,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${id}/`],
    },
    null,
    2,
  ) + '\n',
);

console.log(`Native host installed.

  host        ${installedHost}
  launcher    ${launcher}  (uses ${process.execPath})
  site rules  ${rulesPath}
  settings    ${configPath}
  registered  ${hostManifest}

Next steps:

1. Load the extension
   Open chrome://extensions, turn on "Developer mode", click "Load unpacked" and choose:
     ${builtExtension}
   The ID shown on its card must be:
     ${id}

2. Register the MCP server with Claude Code
     claude mcp add --scope user web-hands -- node ${builtServer}

3. Check the connection
     npm run doctor

Run \`npm run setup\` again after every build, and after switching Node versions.`);
