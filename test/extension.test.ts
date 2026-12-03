// Runs the real, bundled extension worker against a stand-in for Chrome's extension API.
// The extension is the last point before a page is touched, so its checks are tested here directly.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import type { ExtReply } from '../shared/protocol.js';
import { built, until } from './helpers.js';

type Listener = (...args: any[]) => void;
function event() {
  const listeners: Listener[] = [];
  return { addListener: (listener: Listener) => void listeners.push(listener), fire: (...args: unknown[]) => listeners.forEach((l) => l(...args)) };
}

function loadExtension() {
  const connections: string[] = [];
  const replies: ExtReply[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (reply: ExtReply) => void replies.push(reply) };
  const tabs = new Map<number, { id: number; url: string; title: string; active: boolean }>();
  const session: Record<string, unknown> = {};
  let nextTabId = 100;
  const chrome = {
    runtime: {
      connectNative: (name: string) => (connections.push(name), port),
      lastError: undefined as { message: string } | undefined,
      onStartup: event(),
      onInstalled: event(),
      getManifest: () => ({ version: '0.1.0' }),
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    alarms: { create: async () => {}, onAlarm: event() },
    tabs: {
      create: async ({ url, active }: { url: string; active: boolean }) => {
        const tab = { id: nextTabId++, url, title: '', active };
        tabs.set(tab.id, tab);
        return tab;
      },
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return tab;
      },
      onRemoved: event(),
    },
    storage: {
      session: {
        get: async (key: string) => ({ [key]: structuredClone(session[key]) }),
        set: async (items: Record<string, unknown>) => void Object.assign(session, structuredClone(items)),
      },
    },
  };
  vm.runInNewContext(readFileSync(built('extension/background.js'), 'utf8'), {
    chrome,
    URL, // a web API, so a bare vm context does not have it
    navigator: { userAgent: 'Chrome/158.0.0.0 (test)' },
    console: { log() {}, warn() {} },
  });

  let lastId = 0;
  const callTool = async (sessionId: string, tool: string, args: Record<string, unknown> = {}) => {
    const id = ++lastId;
    port.onMessage.fire({ id, session: sessionId, tool, args });
    await until(() => replies.some((reply) => reply.id === id), `a reply to ${tool}`);
    // Copy out of the vm context so assertions compare plain objects from this realm.
    return structuredClone(replies.find((reply) => reply.id === id)!);
  };
  return { chrome, port, tabs, connections, callTool };
}

test('the extension connects to the host when it starts, and again after the connection drops', () => {
  const { chrome, port, connections } = loadExtension();
  assert.deepEqual(connections, ['com.web_hands.host']);

  chrome.alarms.onAlarm.fire();
  assert.equal(connections.length, 1, 'no second connection while one is open');

  chrome.runtime.lastError = { message: 'Native host has exited.' };
  port.onDisconnect.fire();
  chrome.alarms.onAlarm.fire();
  assert.equal(connections.length, 2);
});

test('tab_open opens http(s) pages in the background and nothing else', async () => {
  const { tabs, callTool } = loadExtension();

  const opened = await callTool('session-a', 'tab_open', { url: 'https://example.com/' });
  assert.equal(opened.ok, true);
  assert.deepEqual([...tabs.values()], [{ id: 100, url: 'https://example.com/', title: '', active: false }]);

  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,hi', 'example.com', undefined]) {
    const refused = await callTool('session-a', 'tab_open', { url });
    assert.equal(refused.ok, false, `${String(url)} must be refused`);
  }
  assert.equal(tabs.size, 1, 'a refused URL must not open a tab');
});

test('each session lists only the tabs it opened, and closed tabs drop out', async () => {
  const { chrome, tabs, callTool } = loadExtension();
  await callTool('session-a', 'tab_open', { url: 'https://a.example/' });
  await callTool('session-a', 'tab_open', { url: 'https://a.example/2' });
  await callTool('session-b', 'tab_open', { url: 'https://b.example/' });

  const list = async (session: string) => {
    const reply = await callTool(session, 'tabs_list');
    assert.equal(reply.ok, true);
    return (reply as { result: { url: string }[] }).result.map((tab) => tab.url);
  };
  assert.deepEqual(await list('session-a'), ['https://a.example/', 'https://a.example/2']);
  assert.deepEqual(await list('session-b'), ['https://b.example/']);
  assert.deepEqual(await list('session-c'), []);

  tabs.delete(100); // the user closes a tab and Chrome tells the extension
  chrome.tabs.onRemoved.fire(100);
  tabs.delete(102); // a tab closed while the worker was asleep: no event arrives
  assert.deepEqual(await list('session-a'), ['https://a.example/2']);
  assert.deepEqual(await list('session-b'), []);
});

test('an unknown tool is refused', async () => {
  const { callTool } = loadExtension();
  const reply = await callTool('session-a', 'run_javascript', { code: 'alert(1)' });
  assert.deepEqual(reply, { id: 1, ok: false, error: 'Unknown tool: run_javascript' });
});
