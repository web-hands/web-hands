// Test doubles: an MCP client that drives the real server, and a stand-in for Chrome that drives the real host.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { frame, unframer } from '../shared/native.js';
import type { ExtNotice, ExtReply, ExtRequest, FileReply, LogReply, RulesPush } from '../shared/protocol.js';

/** Repository root. Tests run from dist/test/. */
export const root = new URL('../../', import.meta.url);
export const built = (path: string) => fileURLToPath(new URL(`dist/${path}`, root));

/** A private stand-in for ~/.web-hands. Kept short: unix socket paths are limited to 104 bytes on macOS. */
export function tempDir(): string {
  const dir = mkdtempSync('/tmp/web-hands-test-');
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (condition()) return;
    await sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const run = (script: string, dir: string): ChildProcess =>
  spawn(process.execPath, [built(script)], { env: { ...process.env, WEB_HANDS_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });

export type ToolResult = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };

/** Starts the MCP server and completes the handshake. */
export async function startServer(dir: string) {
  const child = run('server/index.js', dir);
  const waiting = new Map<number, (reply: { result: unknown }) => void>();
  createInterface(child.stdout!).on('line', (line) => {
    const message = JSON.parse(line) as { id: number; result: unknown };
    waiting.get(message.id)?.(message);
  });
  let lastId = 0;
  const request = (method: string, params: unknown) =>
    new Promise<{ result: unknown }>((resolve) => {
      const id = ++lastId;
      waiting.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    child,
    tool: async (name: string, args: Record<string, unknown> = {}) =>
      (await request('tools/call', { name, arguments: args })).result as ToolResult,
  };
}

/** Starts the native host with `extension` playing the part of the Chrome extension. */
export async function startHost(dir: string, extension: (request: ExtRequest) => unknown, siteOf: (request: ExtRequest) => string | undefined = () => undefined, profile = 'main') {
  const child = run('host.mjs', dir);
  /** The host's socket: one per host, named after its process. */
  const socket = join(dir, 'hosts', `${child.pid}.sock`);
  /** Everything the host sent, in order: rules files as "rules", calls by their tool name. */
  const received: string[] = [];
  const rules: RulesPush['rules'][] = [];
  const files: FileReply['file'][] = [];
  const logs: LogReply['log'][] = [];
  child.stdout!.on(
    'data',
    unframer((message) => {
      if ('rules' in (message as object)) {
        received.push('rules');
        rules.push((message as RulesPush).rules);
        return;
      }
      if ('file' in (message as object)) return void files.push((message as FileReply).file);
      if ('log' in (message as object)) return void logs.push((message as LogReply).log);
      const request = message as ExtRequest;
      received.push(request.tool);
      let reply: ExtReply;
      try {
        reply = { id: request.id, ok: true, result: extension(request) };
      } catch (error) {
        reply = { id: request.id, ok: false, error: (error as Error).message };
      }
      const site = siteOf(request);
      child.stdin!.write(frame(site === undefined ? reply : { ...reply, site }));
    }),
  );
  // The extension says which Chrome profile it is in before anything else; the host opens its socket only then.
  child.stdin!.write(frame({ profile }));
  await until(() => existsSync(socket), 'the host socket');
  return { child, socket, received, rules, files, logs, notify: (notice: ExtNotice) => void child.stdin!.write(frame(notice)) };
}
