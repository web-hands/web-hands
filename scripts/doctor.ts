// `npm run doctor`: checks each link from this repository to the extension and says which one is broken.
import { existsSync, readFileSync } from 'node:fs';
import { configPath, errorLogPath } from '../shared/paths.js';
import type { Status } from '../shared/protocol.js';
import { callEach } from '../server/bridge.js';
import { builtExtension, builtHost, builtServer, extensionId, hostManifest, installedHost, launcher } from './lib.js';

let failed = false;
function check(ok: boolean, label: string, fix: string): boolean {
  console.log(`${ok ? '✔' : '✖'} ${label}`);
  if (!ok) {
    console.log(`    ${fix}`);
    failed = true;
  }
  return ok;
}
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

check(existsSync(builtHost) && existsSync(builtServer) && existsSync(builtExtension), 'Project is built', 'Run `npm run build`.');

const launcherText = read(launcher);
const node = launcherText?.match(/^exec "([^"]+)"/m)?.[1];
if (check(launcherText !== undefined, `Launcher exists (${launcher})`, 'Run `npm run setup`.')) {
  check(node !== undefined && existsSync(node), `Launcher's Node exists (${node})`, 'Node moved or was removed. Run `npm run setup` again.');
}

const built = existsSync(builtHost) ? readFileSync(builtHost) : undefined;
const installed = existsSync(installedHost) ? readFileSync(installedHost) : undefined;
check(
  built !== undefined && installed !== undefined && built.equals(installed),
  'Installed host matches the build',
  'The build is newer than the installed host. Run `npm run setup` again.',
);

const id = extensionId();
const registered = read(hostManifest);
if (check(registered !== undefined, 'Host is registered with Chrome', 'Run `npm run setup`.')) {
  const manifest = JSON.parse(registered!) as { path?: string; allowed_origins?: string[] };
  check(manifest.path === launcher, 'Registration points at the launcher', 'Run `npm run setup` again.');
  check(
    manifest.allowed_origins?.includes(`chrome-extension://${id}/`) ?? false,
    `Registration allows extension ${id}`,
    'Run `npm run setup` again.',
  );
}

const settings = read(configPath);
if (settings !== undefined) {
  let problem = '';
  try {
    const data = JSON.parse(settings) as Record<string, unknown>;
    if (typeof data !== 'object' || data === null || Array.isArray(data)) problem = 'it must be an object';
  } catch (error) {
    problem = (error as Error).message;
  }
  check(problem === '', 'config.json can be read', `${problem}. Until it is fixed the defaults apply (keep 30 days, do not record typed text).`);
}

try {
  // One answer per Chrome profile that has the extension.
  const answers = await callEach('status', 5_000);
  for (const { profile, result } of answers) {
    const status = result as Status;
    const where = answers.length > 1 ? ` in profile ${profile}` : '';
    check(true, `Extension answered${where} (web-hands ${status.extension}, ${status.browser.match(/Chrome\/[\d.]+/)?.[0] ?? 'Chrome'}, profile name "${profile}")`, '');
    check(status.rules === 'ok', `Extension${where} has the site rules (${status.rulesFile ?? 'rules.json'})`, status.rules ?? 'The extension is older than this build. Reload it in chrome://extensions.');
  }
  const names = answers.map(({ profile }) => profile);
  check(new Set(names).size === names.length, 'Profile names are different from each other', 'Two Chrome profiles have the same name. Rename one on the page the web-hands toolbar icon opens.');
} catch {
  check(
    false,
    'Extension answers',
    [
      'The host is not running, which means the extension has not connected to it. Check, in order:',
      '- Chrome is open.',
      `- chrome://extensions shows web-hands enabled, loaded from ${builtExtension}`,
      `- its ID is ${id}`,
      '- hover the web-hands toolbar icon: it shows why the connection failed.',
      '- after fixing something, wait 30 seconds or click the reload button on the extension card.',
    ].join('\n    '),
  );
  const errors = read(errorLogPath)?.trim().split('\n').slice(-3);
  if (errors?.length) console.log(`    Last host errors (${errorLogPath}):\n      ${errors.join('\n      ')}`);
}

process.exit(failed ? 1 : 0);
