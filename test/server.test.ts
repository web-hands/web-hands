import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// This file runs from dist/test/, so the repository root is two levels up.
const root = new URL('../../', import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

test('server answers initialize on a clean stdout, with one version everywhere', { timeout: 10_000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('dist/server/index.js', root))], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    }) + '\n');
    // The first stdout line must already be valid JSON-RPC: a stray log line here breaks every client.
    const [line] = await once(createInterface(child.stdout), 'line');
    const reply = JSON.parse(line);
    assert.equal(reply.id, 1);
    assert.equal(reply.result.serverInfo.name, 'web-hands');

    const { version } = readJson('package.json');
    assert.equal(reply.result.serverInfo.version, version);
    assert.equal(readJson('extension/manifest.json').version, version);
  } finally {
    child.kill();
  }
});
