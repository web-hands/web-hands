// The whole path except Chrome itself: MCP client → server → unix socket → host → (stand-in extension).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtRequest, TabInfo } from '../shared/protocol.js';
import { checkUrl } from '../shared/url.js';
import { built, startHost, startServer, tempDir, until } from './helpers.js';

/** Behaves like the extension's tools, including keeping each session's tabs apart. */
function fakeExtension() {
  const tabs: (TabInfo & { session: string })[] = [];
  return (request: ExtRequest): unknown => {
    if (request.tool === 'tab_open') {
      const checked = checkUrl(request.args.url);
      if (!checked.ok) throw new Error(checked.error);
      const tab = { id: tabs.length + 1, title: `Title of ${checked.url}`, url: checked.url, session: request.session };
      tabs.push(tab);
      return { id: tab.id, title: tab.title, url: tab.url };
    }
    if (request.tool === 'tabs_list') {
      return tabs.filter((tab) => tab.session === request.session).map(({ id, title, url }) => ({ id, title, url }));
    }
    throw new Error(`Unknown tool: ${request.tool}`);
  };
}

const text = (result: { content: { text: string }[] }) => result.content.map((part) => part.text).join('\n');

test('two sessions open tabs through the host and each sees only its own', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const host = await startHost(dir, fakeExtension());
  const a = await startServer(dir);
  const b = await startServer(dir);
  t.after(() => [host, a.child, b.child].forEach((child) => child.kill()));

  const opened = await a.tool('tab_open', { url: 'https://example.com/' });
  assert.equal(opened.isError, undefined);
  assert.match(text(opened), /Opened tab 1/);

  const listA = text(await a.tool('tabs_list'));
  assert.match(listA, /tab 1: Title of https:\/\/example\.com\/ \| https:\/\/example\.com\//);
  assert.match(listA, /^\[untrusted page content [0-9a-f]{12} begins/, 'page titles must be marked as untrusted');
  assert.match(text(await b.tool('tabs_list')), /No tabs/);

  const blocked = await a.tool('tab_open', { url: 'file:///etc/passwd' });
  assert.equal(blocked.isError, true);
  assert.match(text(blocked), /only http and https/);

  await t.test('the socket and the folder are private to the user', () => {
    assert.equal(statSync(join(dir, 'host.sock')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'log')).mode & 0o777, 0o700);
  });

  await t.test('every call is in the activity log, including the refused one', () => {
    const [file] = readdirSync(join(dir, 'log'));
    assert.match(file ?? '', /^\d{4}-\d{2}-\d{2}\.jsonl$/);
    const lines = readFileSync(join(dir, 'log', file!), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => [line.tool, line.ok]), [
      ['tab_open', true],
      ['tabs_list', true],
      ['tabs_list', true],
      ['tab_open', false],
    ]);
    assert.equal(lines[0].url, 'https://example.com/');
    assert.equal(lines[3].url, 'file:///etc/passwd');
    assert.match(lines[3].error, /only http and https/);
    assert.notEqual(lines[1].session, lines[2].session);
  });

  await t.test('when Chrome goes away the tool says so instead of hanging', async () => {
    host.stdin!.end(); // Chrome closes stdin to stop the host
    await once(host, 'exit');
    assert.equal(existsSync(join(dir, 'host.sock')), false, 'the host removes its socket on the way out');
    const result = await a.tool('tabs_list');
    assert.equal(result.isError, true);
    assert.match(text(result), /Chrome is not connected/);
  });

  await t.test('the server reconnects when Chrome comes back', async () => {
    const again = await startHost(dir, fakeExtension());
    t.after(() => again.kill());
    assert.match(text(await a.tool('tabs_list')), /No tabs/);
  });
});

test('a second host refuses to start and leaves the first one working', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const first = await startHost(dir, fakeExtension());
  t.after(() => first.kill());

  assert.throws(() => execFileSync(process.execPath, [built('host.mjs')], { env: { ...process.env, WEB_HANDS_DIR: dir }, input: '' }));
  assert.match(readFileSync(join(dir, 'host-error.log'), 'utf8'), /already running/);

  const server = await startServer(dir);
  t.after(() => server.child.kill());
  assert.match(text(await server.tool('tabs_list')), /No tabs/);
});

test('setup installs a host that Chrome can start', { timeout: 20_000, skip: process.platform !== 'darwin' }, async () => {
  const dir = tempDir();
  const chromeDir = tempDir();
  const env = { ...process.env, WEB_HANDS_DIR: dir, WEB_HANDS_CHROME_DIR: chromeDir };
  const output = execFileSync(process.execPath, [built('scripts/setup.js')], { env, encoding: 'utf8' });

  const manifest = JSON.parse(readFileSync(join(chromeDir, 'NativeMessagingHosts', 'com.web_hands.host.json'), 'utf8'));
  assert.equal(manifest.name, 'com.web_hands.host');
  assert.equal(manifest.type, 'stdio');
  assert.equal(manifest.path, join(dir, 'host.sh'));
  assert.equal(manifest.allowed_origins.length, 1);
  assert.match(manifest.allowed_origins[0], /^chrome-extension:\/\/[a-p]{32}\/$/);
  assert.ok(output.includes(manifest.allowed_origins[0].slice(19, 51)), 'setup prints the id to compare with Chrome');
  assert.equal(statSync(dir).mode & 0o777, 0o700);

  // Start the host exactly as Chrome would: through the launcher, with almost no environment.
  const { spawn } = await import('node:child_process');
  const host = spawn(manifest.path, [], { env: { WEB_HANDS_DIR: dir, PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await until(() => existsSync(join(dir, 'host.sock')), 'the installed host to start');
  } finally {
    host.kill();
  }

  // doctor agrees with setup about everything except the extension, which is not there in a test.
  let report = '';
  try {
    execFileSync(process.execPath, [built('scripts/doctor.js')], { env, encoding: 'utf8' });
  } catch (error) {
    report = (error as { stdout: string }).stdout;
  }
  assert.equal((report.match(/^✖/gm) ?? []).length, 1, report);
  assert.match(report, /✖ Extension answers/);

  // After a Node upgrade the launcher points at a Node that is gone. doctor must say so.
  writeFileSync(manifest.path, '#!/bin/sh\nexec "/no/such/node" "host.mjs"\n');
  try {
    execFileSync(process.execPath, [built('scripts/doctor.js')], { env, encoding: 'utf8' });
  } catch (error) {
    report = (error as { stdout: string }).stdout;
  }
  assert.match(report, /✖ Launcher's Node exists/);
});
