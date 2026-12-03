// Shared by setup and doctor.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dir } from '../shared/paths.js';
import { HOST_NAME } from '../shared/protocol.js';

/** Repository root. This file runs from dist/scripts/. */
export const repo = fileURLToPath(new URL('../../', import.meta.url));

export const builtHost = join(repo, 'dist', 'host.mjs');
export const builtServer = join(repo, 'dist', 'server', 'index.js');
export const builtExtension = join(repo, 'dist', 'extension');

// Chrome runs the copies in ~/.web-hands, not the repository: macOS may refuse to let Chrome read
// a repository that lives under Documents, Desktop or Downloads.
export const installedHost = join(dir, 'host.mjs');
export const launcher = join(dir, 'host.sh');

// WEB_HANDS_CHROME_DIR exists so tests never touch the real Chrome folder.
const chromeDir = process.env.WEB_HANDS_CHROME_DIR ?? join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
export const hostManifest = join(chromeDir, 'NativeMessagingHosts', `${HOST_NAME}.json`);

/** Chrome derives an extension's id from its public key: the first 16 bytes of the SHA-256, written with a–p for 0–f. */
export function extensionId(): string {
  const manifest = JSON.parse(readFileSync(join(repo, 'extension', 'manifest.json'), 'utf8')) as { key: string };
  const hex = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  return hex.replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}
