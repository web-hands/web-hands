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
  return {
    addListener: (listener: Listener) => void listeners.push(listener),
    removeListener: (listener: Listener) => void listeners.splice(listeners.indexOf(listener), 1),
    fire: (...args: unknown[]) => [...listeners].forEach((l) => l(...args)),
    count: () => listeners.length,
  };
}

function loadExtension() {
  const connections: string[] = [];
  const replies: ExtReply[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (reply: ExtReply) => void replies.push(reply) };
  const tabs = new Map<number, { id: number; url: string; title: string; active: boolean; status: string; groupId?: number }>();
  const injections: { target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; files?: string[]; func?: unknown; world?: string }[] = [];
  const navigations: unknown[] = [];
  const session: Record<string, unknown> = {};
  let nextTabId = 100;
  const onUpdated = event();
  /** A tab loading a page: Chrome reports "loading", then "complete". */
  const load = (id: number, url: string) => {
    tabs.get(id)!.url = url;
    onUpdated.fire(id, { status: 'loading' });
    setTimeout(() => onUpdated.fire(id, { status: 'complete' }), 5);
  };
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
        const tab = { id: nextTabId++, url, title: '', active, status: 'complete' };
        tabs.set(tab.id, tab);
        return tab;
      },
      update: async (id: number, change: { url: string }) => {
        navigations.push(change.url);
        load(id, change.url);
      },
      onUpdated,
      remove: async (id: number) => void tabs.delete(id),
      group: async ({ tabIds, groupId = 500 + tabs.size }: { tabIds: number; groupId?: number }) => {
        tabs.get(tabIds)!.groupId = groupId;
        return groupId;
      },
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return tab;
      },
      onRemoved: event(),
    },
    tabGroups: { update: async () => {} },
    scripting: {
      // Stands in for the content scripts: answers as a page with one frame would.
      executeScript: async (injection: (typeof injections)[number]) => {
        injections.push(injection);
        if (!injection.func) return [{ frameId: 0, result: null }];
        const source = String(injection.func);
        const frame = { token: 't', title: 'Fake page', url: tabs.get(injection.target.tabId)!.url, scroll: { y: 0, height: 100, viewport: 100 } };
        if (source.includes('history.go')) {
          const steps = (injection as unknown as { args: number[] }).args[0]!;
          navigations.push(`history ${steps}`);
          if (steps === -1) load(injection.target.tabId, 'https://a.example/'); // going forward finds nothing
          return [{ frameId: 0, result: null }];
        }
        if (source.includes('.announce(')) return [{ frameId: 0, result: null }];
        if (source.includes('__webHandsText')) return [{ frameId: 0, result: { title: frame.title, url: frame.url, text: 'Fake text', total: 9 } }];
        if (source.includes('.link(')) {
          // Link 1 leads to a web page, link 2 to a script, anything else is not a link.
          const ref = (injection as unknown as { args: number[] }).args[0];
          return [{ frameId: 0, result: ref === 1 ? { href: 'https://c.example/next' } : ref === 2 ? { href: 'javascript:alert(1)' } : { error: 'not a link' } }];
        }
        if (source.includes('.scroll(')) return [{ frameId: injection.target.frameIds?.[0] ?? 0, result: frame.scroll }];
        return [{ frameId: 0, result: { ...frame, lines: [{ depth: 0, text: 'button "OK"', ref: 1 }] } }];
      },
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
    URL, // web APIs: a bare vm context does not have them
    setTimeout,
    clearTimeout,
    history: { go() {} },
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
  return { chrome, port, tabs, connections, injections, navigations, onUpdated, callTool };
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
  assert.deepEqual([...tabs.values()], [{ id: 100, url: 'https://example.com/', title: '', active: false, status: 'complete', groupId: 501 }]);

  await callTool('session-a', 'tab_open', { url: 'https://example.com/2' });
  await callTool('session-b', 'tab_open', { url: 'https://example.com/3' });
  assert.equal(tabs.get(101)!.groupId, 501, "a session's tabs share one tab group");
  assert.notEqual(tabs.get(102)!.groupId, 501, 'another session gets its own group');
  tabs.delete(101);
  tabs.delete(102);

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

test("a session cannot read, move or close a tab it did not open", async () => {
  const { tabs, injections, navigations, callTool } = loadExtension();
  await callTool('session-a', 'tab_open', { url: 'https://a.example/' });
  // Tab 7 stands for a tab the user opened themselves: Chrome knows it, web-hands does not.
  tabs.set(7, { id: 7, url: 'https://mail.example/inbox', title: 'Inbox', active: true, status: 'complete' });

  for (const tab of [100, 7, 999, '100', 100.5, undefined]) {
    for (const [tool, args] of [
      ['page_snapshot', {}],
      ['page_text', {}],
      ['page_scroll', { to: 'down' }],
      ['tab_navigate', { url: 'https://evil.example/' }],
      ['tab_navigate', { to: 'back' }],
      ['tab_navigate', { ref: 'e1' }],
      ['tab_close', {}],
    ] as const) {
      const reply = await callTool('session-b', tool, { tab, ...args });
      assert.equal(reply.ok, false, `${tool} on tab ${String(tab)} must be refused`);
    }
  }
  assert.deepEqual(injections, [], 'no script was injected anywhere');
  assert.deepEqual(navigations, [], 'no tab was navigated');
  assert.deepEqual([...tabs.keys()], [100, 7], 'no tab was closed');
});

test('page tools read only http(s) pages, and only in the isolated world', async () => {
  const { tabs, injections, callTool } = loadExtension();
  await callTool('session-a', 'tab_open', { url: 'https://a.example/' });

  const snapshot = await callTool('session-a', 'page_snapshot', { tab: 100 });
  assert.deepEqual(snapshot, {
    id: 2,
    ok: true,
    result: { title: 'Fake page', url: 'https://a.example/', scroll: { y: 0, height: 100, viewport: 100 }, lines: [{ depth: 0, text: 'button "OK"', ref: 'e1' }] },
  });
  assert.equal((await callTool('session-a', 'page_text', { tab: 100 })).ok, true);
  assert.equal((await callTool('session-a', 'page_scroll', { tab: 100, ref: 'f8e3' })).ok, true);
  assert.equal((await callTool('session-a', 'page_scroll', { tab: 100, ref: 'e3); alert(1' })).ok, false);

  assert.deepEqual(
    injections.map((injection) => injection.files?.[0] ?? 'call'),
    ['snapshot.js', 'call', 'call', 'text.js', 'call', 'snapshot.js', 'call'],
  );
  assert.deepEqual(structuredClone(injections.at(-1)!.target), { tabId: 100, frameIds: [8] }, 'a ref in a child frame is handled in that frame');
  for (const injection of injections) assert.equal(injection.world, undefined, 'scripts must not run in the page\'s own world');

  // The tab ends up somewhere that is not a web page (a redirect, or the user typed an address).
  injections.length = 0;
  for (const url of ['chrome://settings/', 'file:///etc/hosts', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/x.html', 'about:blank']) {
    tabs.get(100)!.url = url;
    for (const tool of ['page_snapshot', 'page_text', 'page_scroll']) {
      assert.equal((await callTool('session-a', tool, { tab: 100, to: 'down' })).ok, false, `${tool} on ${url} must be refused`);
    }
  }
  assert.deepEqual(injections, []);
});

test('tab_navigate goes only to http(s) URLs', async () => {
  const { navigations, onUpdated, callTool } = loadExtension();
  await callTool('session-a', 'tab_open', { url: 'https://a.example/' });

  assert.deepEqual((await callTool('session-a', 'tab_navigate', { tab: 100, url: 'https://b.example/' }) as { result: unknown }).result, { id: 100, title: '', url: 'https://b.example/' });
  assert.deepEqual((await callTool('session-a', 'tab_navigate', { tab: 100, to: 'back' }) as { result: unknown }).result, { id: 100, title: '', url: 'https://a.example/' });
  assert.deepEqual(await callTool('session-a', 'tab_navigate', { tab: 100, to: 'forward' }), { id: 4, ok: false, error: "There is no page to go forward to in this tab's history." });
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'b.example']) {
    assert.equal((await callTool('session-a', 'tab_navigate', { tab: 100, url })).ok, false, `${url} must be refused`);
  }
  assert.equal((await callTool('session-a', 'tab_navigate', { tab: 100 })).ok, false);

  // Following a link: its address is read from the page and checked like any other.
  assert.deepEqual((await callTool('session-a', 'tab_navigate', { tab: 100, ref: 'e1' }) as { result: unknown }).result, { id: 100, title: '', url: 'https://c.example/next' });
  for (const ref of ['e2', 'e3', 'nonsense']) assert.equal((await callTool('session-a', 'tab_navigate', { tab: 100, ref })).ok, false, `${ref} must be refused`);
  assert.deepEqual(navigations, ['https://b.example/', 'history -1', 'history 1', 'https://c.example/next']);
  assert.equal(onUpdated.count(), 0, 'no listener is left behind');

  assert.equal((await callTool('session-a', 'tab_close', { tab: 100 })).ok, true);
  assert.deepEqual((await callTool('session-a', 'tabs_list') as { result: unknown }).result, []);
});
