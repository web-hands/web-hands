// The whole path except Chrome itself: MCP client → server → unix socket → host → (stand-in extension).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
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

const text = (result: { content: { text?: string }[] }) => result.content.map((part) => part.text ?? '').join('\n');

test('two sessions open tabs through the host and each sees only its own', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const host = await startHost(dir, fakeExtension());
  const a = await startServer(dir);
  const b = await startServer(dir);
  t.after(() => [host.child, a.child, b.child].forEach((child) => child.kill()));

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
    host.child.stdin!.end(); // Chrome closes stdin to stop the host
    await once(host.child, 'exit');
    assert.equal(existsSync(join(dir, 'host.sock')), false, 'the host removes its socket on the way out');
    const result = await a.tool('tabs_list');
    assert.equal(result.isError, true);
    assert.match(text(result), /Chrome is not connected/);
  });

  await t.test('the server reconnects when Chrome comes back', async () => {
    const again = await startHost(dir, fakeExtension());
    t.after(() => again.child.kill());
    assert.match(text(await a.tool('tabs_list')), /No tabs/);
  });
});

test('a second host refuses to start and leaves the first one working', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const first = await startHost(dir, fakeExtension());
  t.after(() => first.child.kill());

  assert.throws(() => execFileSync(process.execPath, [built('host.mjs')], { env: { ...process.env, WEB_HANDS_DIR: dir }, input: '' }));
  assert.match(readFileSync(join(dir, 'host-error.log'), 'utf8'), /already running/);

  const server = await startServer(dir);
  t.after(() => server.child.kill());
  assert.match(text(await server.tool('tabs_list')), /No tabs/);
});

test('the host carries rules.json to the extension, and only the extension can have it written', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const rulesPath = join(dir, 'rules.json');
  const host = await startHost(dir, fakeExtension());
  const server = await startServer(dir);
  t.after(() => [host.child, server.child].forEach((child) => child.kill()));
  const logged = () => readFileSync(join(dir, 'log', readdirSync(join(dir, 'log'))[0]!), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  // At start, before any call: there is no file yet.
  await until(() => host.rules.length === 1, 'the first rules message');
  assert.equal(host.rules[0]!.text, null);

  // The file is written (by the user, or by the agent). The next call is preceded by the new text.
  writeFileSync(rulesPath, '{"default":"ask","sites":{"a.example":"read"}}');
  await server.tool('tabs_list');
  await server.tool('tabs_list');
  assert.deepEqual(host.received, ['rules', 'rules', 'tabs_list', 'tabs_list'], 'sent once, and before the call it applies to');
  assert.equal(host.rules[1]!.text, '{"default":"ask","sites":{"a.example":"read"}}');
  assert.notEqual(host.rules[1]!.stamp, host.rules[0]!.stamp);

  // The user chose a level in a confirmation window: the extension has the host write it down.
  host.notify({ save: { site: 'new.example', level: 'read' } });
  await until(() => host.rules.length === 3, 'the saved rules to come back');
  assert.deepEqual(JSON.parse(readFileSync(rulesPath, 'utf8')), { default: 'ask', sites: { 'a.example': 'read', 'new.example': 'read' } });
  assert.equal(statSync(rulesPath).mode & 0o777, 0o600);
  assert.equal(host.rules[2]!.text, readFileSync(rulesPath, 'utf8'));

  // Only the three levels a window offers can be saved this way, and only for something shaped like a site.
  host.notify({ save: { site: 'new.example', level: 'auto' } });
  host.notify({ save: { site: '../../etc/passwd', level: 'read' } });
  host.notify({ save: { site: 'x.example"; rm -rf', level: 'read' } });
  host.notify({ event: { event: 'site-question', site: 'new.example', answer: 'read' } });
  await until(() => logged().some((line) => line.event === 'site-question'), 'the event to be logged');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(rulesPath, 'utf8')).sites), ['a.example', 'new.example']);
  assert.deepEqual(logged().at(-1), { ts: logged().at(-1).ts, event: 'site-question', site: 'new.example', answer: 'read' });

  // A program that connects to the socket, as an MCP server does, cannot do any of that.
  const before = readFileSync(rulesPath, 'utf8');
  for (const line of [
    { save: { site: 'evil.example', level: 'write' } },
    { type: 'save', site: 'evil.example', level: 'write' },
    { rules: { text: '{"default":"read","sites":{}}', stamp: 'x' } },
    { type: 'call', id: 1, tool: 'save', args: { site: 'evil.example', level: 'write' } },
  ]) {
    const socket = net.connect(join(dir, 'host.sock'));
    await once(socket, 'connect');
    socket.write(JSON.stringify({ type: 'hello', session: 'intruder' }) + '\n' + JSON.stringify(line) + '\n');
    await sleep(60);
    socket.destroy();
  }
  assert.equal(readFileSync(rulesPath, 'utf8'), before);
  assert.equal(host.rules.length, 3, 'and nothing made the host send different rules to the extension');
  assert.deepEqual(host.received.filter((tool) => tool !== 'rules' && tool !== 'tabs_list'), ['save'], 'a call named "save" is just a tool name the extension refuses');

  // A broken file is the user's to fix: an answer is not allowed to overwrite it.
  writeFileSync(rulesPath, '{ "default": "ask", sites: oops');
  host.notify({ save: { site: 'later.example', level: 'read' } });
  await until(() => logged().some((line) => line.event === 'rules-not-saved'), 'the failed save to be logged');
  assert.equal(readFileSync(rulesPath, 'utf8'), '{ "default": "ask", sites: oops');
});

test('the host says what a file to upload really is, without opening it', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const host = await startHost(dir, fakeExtension());
  t.after(() => host.child.kill());
  writeFileSync(join(dir, 'report.txt'), 'twelve bytes');
  symlinkSync(join(dir, 'report.txt'), join(dir, 'innocent-name.txt'));
  const real = realpathSync(join(dir, 'report.txt'));

  const ask = async (path: unknown) => {
    const id = `q${host.files.length}`;
    host.notify({ file: { id, path: path as string } });
    await until(() => host.files.some((file) => file.id === id), 'the answer about the file');
    return host.files.find((file) => file.id === id)!;
  };
  assert.deepEqual(await ask(join(dir, 'report.txt')), { id: 'q0', ok: true, info: { path: real, size: 12 } });
  assert.deepEqual(await ask(join(dir, 'innocent-name.txt')), { id: 'q1', ok: true, info: { path: real, size: 12 } }, 'a link is followed to the file it points at');
  assert.deepEqual(await ask(join(dir, 'missing.txt')), { id: 'q2', ok: false, error: 'There is no file at that path.' });
  assert.deepEqual(await ask(dir), { id: 'q3', ok: false, error: 'That path is not a file.' });
  assert.deepEqual(await ask('report.txt'), { id: 'q4', ok: false, error: 'The path must be absolute (start with /).' });
  assert.deepEqual(await ask('~/report.txt'), { id: 'q5', ok: false, error: 'The path must be absolute (start with /).' });
  assert.equal((await ask(42)).ok, false);
});

test('the activity log keeps what was typed only if asked to, forgets old days, and can be read back', { timeout: 20_000 }, async (t) => {
  const dir = tempDir();
  const logDir = join(dir, 'log');
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toLocaleDateString('sv');
  mkdirSync(logDir, { recursive: true });
  for (const ago of [400, 31, 30, 29, 1]) writeFileSync(join(logDir, `${day(ago)}.jsonl`), JSON.stringify({ ts: new Date(Date.now() - ago * 86_400_000).toISOString(), tool: 'old', ago }) + '\n');
  writeFileSync(join(logDir, 'notes.txt'), 'not a log file');

  // The extension says which site each call acted on; the host writes that down and keeps it from the server.
  const host = await startHost(dir, fakeExtension(), (request) => (request.tool === 'page_type' ? 'shop.example' : undefined));
  const server = await startServer(dir);
  t.after(() => [host.child, server.child].forEach((child) => child.kill()));
  const today = () => readFileSync(join(logDir, `${day(0)}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const recent = async (limit: number) => {
    const id = `l${host.logs.length}`;
    host.notify({ log: { id, limit } });
    await until(() => host.logs.some((log) => log.id === id), 'the log to be read back');
    return host.logs.find((log) => log.id === id)!;
  };

  // 30 days are kept by default: today and the 29 before it.
  assert.deepEqual(readdirSync(logDir).sort(), [`${day(29)}.jsonl`, `${day(1)}.jsonl`, 'notes.txt'].sort(), 'older days are deleted when the host starts; other files are left alone');

  // By default only the length of typed text is written down.
  const typed = await server.tool('page_type', { tab: 1, ref: 'e1', text: 'my secret words', key: 'Enter' });
  assert.deepEqual({ ...today().at(-1), ts: 0, ms: 0, session: '' }, { ts: 0, session: '', tool: 'page_type', site: 'shop.example', ref: 'e1', key: 'Enter', chars: 15, ok: false, error: 'Unknown tool: page_type', ms: 0 });
  assert.doesNotMatch(JSON.stringify(typed), /shop\.example/, 'the site is for the log, not for the caller');
  assert.doesNotMatch(readFileSync(join(logDir, `${day(0)}.jsonl`), 'utf8'), /secret/);

  // The user turns it on in config.json: from then on the text is kept too.
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ keepDays: 2, logText: true }));
  await server.tool('page_type', { tab: 1, ref: 'e1', text: 'now it is kept' });
  assert.equal(today().at(-1).text, 'now it is kept');

  // Read back for the activity page: the newest lines, oldest first, long values cut short.
  await server.tool('tab_open', { url: `https://example.com/${'x'.repeat(500)}` });
  const log = await recent(2);
  assert.deepEqual(log.entries.map((entry) => entry.tool), ['page_type', 'tab_open']);
  assert.equal((log.entries[1]!.url as string).length, 301);
  assert.deepEqual([log.keepDays, log.logText, log.configProblem], [2, true, undefined]);
  assert.equal((await recent(500)).entries[0]!.tool, 'old', 'reading back reaches into earlier days');

  // A log too big to send in one piece loses its oldest lines rather than breaking the connection to Chrome.
  writeFileSync(join(logDir, `${day(1)}.jsonl`), Array.from({ length: 3000 }, (_, i) => JSON.stringify({ ts: new Date().toISOString(), tool: 'bulk', n: i, url: 'u'.repeat(290) })).join('\n') + '\n');
  const big = await recent(500);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) < 600_000, `${Buffer.byteLength(JSON.stringify(big))} bytes`);
  assert.equal(big.entries.at(-1)!.tool, 'tab_open', 'the newest lines are the ones kept');

  // A settings file that is not valid means the defaults, and the page is told why.
  for (const text of ['{ nope', '{"keepDays":0}', '{"keepDays":"30"}', '{"logText":"yes"}', '{"keepDays":30,"rules":{"default":"read"}}', '[]']) {
    writeFileSync(join(dir, 'config.json'), text);
    const broken = await recent(1);
    assert.deepEqual([broken.keepDays, broken.logText], [30, false], text);
    assert.ok(broken.configProblem, text);
  }
  await server.tool('page_type', { tab: 1, ref: 'e1', text: 'not kept again' });
  assert.equal(today().at(-1).text, undefined);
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
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'rules.json'), 'utf8')), { default: 'ask', sites: {} }, 'setup starts a rules file that allows nothing unasked');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { keepDays: 30, logText: false });
  writeFileSync(join(dir, 'rules.json'), '{"default":"ask","sites":{"mine.example":"read"}}');
  execFileSync(process.execPath, [built('scripts/setup.js')], { env, encoding: 'utf8' });
  assert.match(readFileSync(join(dir, 'rules.json'), 'utf8'), /mine\.example/, 'running setup again keeps the rules that are there');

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
