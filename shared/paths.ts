// Where web-hands keeps its files. Node only. WEB_HANDS_DIR exists so tests never touch the real folder.
import { homedir } from 'node:os';
import { join } from 'node:path';

export const dir = process.env.WEB_HANDS_DIR ?? join(homedir(), '.web-hands');
export const socketPath = join(dir, 'host.sock');
export const rulesPath = join(dir, 'rules.json');
export const configPath = join(dir, 'config.json');
export const logDir = join(dir, 'log');
export const errorLogPath = join(dir, 'host-error.log');
