// Where web-hands keeps its files. Node only. WEB_HANDS_DIR exists so tests never touch the real folder.
import { homedir } from 'node:os';
import { join } from 'node:path';

export const dir = process.env.WEB_HANDS_DIR ?? join(homedir(), '.web-hands');
// One socket per running host, which is one per Chrome profile that has the extension.
export const hostsDir = join(dir, 'hosts');
export const rulesPath = join(dir, 'rules.json');
/** A profile's own rules file. When it exists, that profile uses it and not rules.json. */
export const rulesPathFor = (profile: string) => join(dir, `rules.${profile}.json`);
export const configPath = join(dir, 'config.json');
export const logDir = join(dir, 'log');
export const errorLogPath = join(dir, 'host-error.log');
