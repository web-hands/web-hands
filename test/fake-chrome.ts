// A stand-in for Chrome's extension API, enough to run the real, bundled service worker in Node.
// Tests drive it the way Chrome and the native host would.
import { readFileSync } from 'node:fs';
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

export const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const origin = `chrome-extension://${EXTENSION_ID}`;

type Tab = { id: number; url: string; title: string; active: boolean; status: string; groupId?: number };
export type FakeFrame = { frameId: number; parentFrameId: number; url: string; /** what the frame's own script says its address is, if different */ reports?: string };

/** `local` is the extension's persistent storage: pass the same object again to model a worker restart. */
export function loadExtension(local: Record<string, unknown> = {}) {
  const connections: string[] = [];
  const sent: any[] = []; // everything the worker posts to the native host
  /** Files the native host would find, by the path the agent gives: the real path (links followed) and the size. */
  const disk = new Map<string, { path: string; size: number }>([['/Users/me/photo.jpg', { path: '/Users/me/photo.jpg', size: 204800 }]]);
  const port = {
    onMessage: event(),
    onDisconnect: event(),
    postMessage: (message: any) => {
      sent.push(structuredClone(message));
      if (message.log) {
        // The host reads back the activity log.
        const log = { id: message.log.id, entries: [{ ts: '2026-12-04T01:02:03.000Z', session: 's', tool: 'tab_open', url: 'https://shop.example/', ok: true, ms: 5 }], keepDays: 30, logText: false };
        return void setTimeout(() => port.onMessage.fire({ log }), 1);
      }
      if (!message.file) return;
      // The host answers a question about a file.
      const info = disk.get(message.file.path);
      setTimeout(() => port.onMessage.fire({ file: info ? { id: message.file.id, ok: true, info } : { id: message.file.id, ok: false, error: 'There is no file at that path.' } }), 1);
    },
  };
  const tabs = new Map<number, Tab>();
  const frames = new Map<number, FakeFrame[]>();
  const redirects = new Map<string, string>();
  /** A tab whose page was replaced by a new document at the same address gets an entry here. */
  const reloads = new Map<number, string>();
  const windows = new Map<number, string>();
  const session: Record<string, unknown> = {};
  const injections: any[] = [];
  const navigations: unknown[] = [];
  const onUpdated = event();
  const onMessage = event();
  const onWindowRemoved = event();
  let accessLevel: unknown;
  /** Debugger commands sent, in order, and which tabs are attached. */
  const commands: { tabId: number; method: string; params: any }[] = [];
  const debugging = new Set<number>();
  const attaches: number[] = [];
  const onDetach = event();
  /** How the page answers the content script's questions about an element. Tests change these. */
  const page = {
    point: { x: 10, y: 20 } as { x: number; y: number } | { error: string },
    frameCovered: false,
    /** Whether the element has the focus now, and whether a click gives it the focus. */
    /** What kind of element the refs are. */
    kind: 'button',
    /** Whether the element is a one-line field, where Enter sends the form. */
    oneLine: false,
    /** Whether pressing Enter takes the cursor out of the element (the form was sent). */
    enterBlurs: false,
    /** Whether the user presses "Cancel" on the debugging bar the moment Enter is pressed. */
    enterCancels: false,
    /** Whether the page asks "Leave site?" when its tab is closed. */
    closeAsks: false,
    focused: false,
    clickFocuses: true,
    /** How long after a click the focus arrives. In a frame from another site it is not at once. */
    focusAfterMs: 0,
    /** How long the page takes to answer where an element is, and where a click on it leads (a link). */
    slowMs: 0,
    /** How many more times the element's place is reported 500 lower than it ends up: a scroll still in flight. */
    stillScrolling: 0,
    clickLeadsTo: undefined as string | undefined,
    /** What else a click does: asks for a file (from which frame), opens a dialog, opens a tab. */
    clickAsksForFile: undefined as string | undefined,
    clickOpensDialog: undefined as { type: string; message: string } | undefined,
    clickOpensTab: undefined as number | undefined,
  };
  let measuredWhileMoving = false;
  const onDebugEvent = event();
  const onTabCreated = event();
  /** A command that never answers because a dialog froze the page; answering the dialog releases it. */
  let frozen: (() => void) | undefined;
  /** A tab whose closing waits for the answer to "Leave site?". */
  let leaving: { id: number; done(): void } | undefined;
  let nextTabId = 100;
  let nextWindowId = 1;

  const framesOf = (tabId: number) =>
    [{ frameId: 0, parentFrameId: -1, url: tabs.get(tabId)!.url } as FakeFrame, ...(frames.get(tabId) ?? [])].map((frame) => ({ ...frame, documentId: `doc-${tabId}-${frame.frameId}${reloads.get(tabId) ?? ''}` }));

  /** A tab loading a page: Chrome reports "loading", then "complete". A redirect lands somewhere else. */
  const load = (id: number, url: string) => {
    const tab = tabs.get(id)!;
    tab.url = redirects.get(url) ?? url;
    tab.title = `Title of ${tab.url}`;
    onUpdated.fire(id, { status: 'loading' });
    setTimeout(() => onUpdated.fire(id, { status: 'complete' }), 5);
  };

  const store = (data: Record<string, unknown>) => ({
    get: async (key: string) => ({ [key]: structuredClone(data[key]) }),
    set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
  });

  const chrome = {
    runtime: {
      id: EXTENSION_ID,
      connectNative: (name: string) => (connections.push(name), port),
      lastError: undefined as { message: string } | undefined,
      onStartup: event(),
      onInstalled: event(),
      onMessage,
      getManifest: () => ({ version: '0.1.0' }),
      getURL: (path: string) => `${origin}/${path}`,
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    alarms: { create: async () => {}, onAlarm: event() },
    windows: {
      create: async ({ url }: { url: string }) => {
        const id = nextWindowId++;
        windows.set(id, url);
        return { id };
      },
      remove: async (id: number) => {
        if (windows.delete(id)) onWindowRemoved.fire(id);
      },
      onRemoved: onWindowRemoved,
    },
    tabs: {
      create: async ({ url, active }: { url: string; active: boolean }) => {
        const tab: Tab = { id: nextTabId++, url: redirects.get(url) ?? url, title: '', active, status: 'complete' };
        tab.title = `Title of ${tab.url}`;
        tabs.set(tab.id, tab);
        return tab;
      },
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return tab;
      },
      update: async (id: number, change: { url: string }) => {
        navigations.push(change.url);
        load(id, change.url);
      },
      onUpdated,
      remove: async (id: number) => {
        if (!page.closeAsks) return void tabs.delete(id);
        // Chrome asks the user, and waits. The debugger hears of the question only if it is attached.
        if (debugging.has(id)) onDebugEvent.fire({ tabId: id }, 'Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
        await new Promise<void>((done) => (leaving = { id, done }));
      },
      group: async ({ tabIds, groupId = 500 + tabs.size }: { tabIds: number; groupId?: number }) => {
        tabs.get(tabIds)!.groupId = groupId;
        return groupId;
      },
      onRemoved: event(),
    },
    tabGroups: { update: async () => {} },
    debugger: {
      attach: async ({ tabId }: { tabId: number }) => {
        attaches.push(tabId);
        debugging.add(tabId);
      },
      // Whether Chrome reports a detach the extension asked for is not something the worker may rely on: here it does not.
      detach: async ({ tabId }: { tabId: number }) => void debugging.delete(tabId),
      sendCommand: async ({ tabId }: { tabId: number }, method: string, params: any) => {
        if (!debugging.has(tabId)) throw new Error('Debugger is not attached to the tab');
        commands.push({ tabId, method, params: structuredClone(params) });
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && page.clickFocuses) setTimeout(() => (page.focused = true), page.focusAfterMs);
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          if (page.clickLeadsTo) setTimeout(() => load(tabId, page.clickLeadsTo!), 50);
          if (page.clickAsksForFile) onDebugEvent.fire({ tabId }, 'Page.fileChooserOpened', { frameId: page.clickAsksForFile, mode: 'selectSingle', backendNodeId: 77 });
          if (page.clickOpensTab !== undefined) {
            tabs.set(page.clickOpensTab, { id: page.clickOpensTab, url: 'https://shop.example/popup', title: 'Popup', active: false, status: 'complete' });
            onTabCreated.fire({ sourceTabId: tabId, tabId: page.clickOpensTab });
          }
          if (page.clickOpensDialog) {
            onDebugEvent.fire({ tabId }, 'Page.javascriptDialogOpening', page.clickOpensDialog);
            await new Promise<void>((resolve) => (frozen = resolve)); // the click does not come back while the dialog is open
          }
        }
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Enter' && page.enterBlurs) page.focused = false;
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && params.key === 'Enter' && page.enterCancels) {
          debugging.delete(tabId);
          onDetach.fire({ tabId }, 'canceled_by_user');
        }
        if (method === 'Page.handleJavaScriptDialog') {
          onDebugEvent.fire({ tabId }, 'Page.javascriptDialogClosed', {});
          frozen?.();
          if (leaving?.id === tabId && params.accept) {
            // As in Chrome: the answer is taken first, and the tab goes a moment later.
            const { done } = leaving;
            setTimeout(() => {
              tabs.delete(tabId);
              debugging.delete(tabId);
              done();
            }, 20);
          }
          if (leaving?.id === tabId) leaving = undefined;
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'top', url: tabs.get(tabId)!.url }, childFrames: (frames.get(tabId) ?? []).map((frame) => ({ frame: { id: `cdp-${frame.frameId}`, url: frame.url } })) } };
        }
        return method === 'Page.captureScreenshot' ? { data: 'RkFLRS1KUEVH' } : {};
      },
      onDetach,
      onEvent: onDebugEvent,
    },
    webNavigation: { getAllFrames: async ({ tabId }: { tabId: number }) => framesOf(tabId), onCreatedNavigationTarget: onTabCreated },
    scripting: {
      // Stands in for the content scripts: each document that was targeted answers.
      executeScript: async (injection: any) => {
        injections.push(injection);
        const tabId: number = injection.target.tabId;
        const targeted = framesOf(tabId).filter((frame) => injection.target.documentIds.includes(frame.documentId));
        const each = (result: (frame: FakeFrame) => unknown) => targeted.map((frame) => ({ frameId: frame.frameId, result: result(frame) }));
        if (!injection.func) return each(() => null);
        const source = String(injection.func);
        const scroll = { y: 0, height: 100, viewport: 100 };
        if (source.includes('history.go')) {
          const steps: number = injection.args[0];
          navigations.push(`history ${steps}`);
          if (steps === -1) load(tabId, 'https://a.example/'); // going forward finds nothing
          return each(() => null);
        }
        if (source.includes('.announce(')) return each(() => null);
        if (source.includes('.link(')) {
          const href = links.get(injection.args[0]);
          return each(() => (href === undefined ? { error: 'not a link' } : { href }));
        }
        if (source.includes('.scroll(') || source.includes('.position(')) return each(() => scroll);
        if (source.includes('.token(')) return each((frame) => `t${frame.frameId}`);
        if (source.includes('.label(')) return each((frame) => ({ text: `${page.kind} "in ${frame.url}"` }));
        if (source.includes('.point(')) {
          await new Promise((resolve) => setTimeout(resolve, page.slowMs));
          const moving = page.stillScrolling > 0 && 'y' in page.point;
          if (moving) page.stillScrolling--;
          measuredWhileMoving = moving;
          return each(() => (moving ? { x: (page.point as { x: number }).x, y: (page.point as { y: number }).y + 500 } : page.point));
        }
        // Each frame sits 100 to the right of and 200 below its parent's corner.
        if (source.includes('.framePoint(')) return each(() => (page.frameCovered ? { error: 'The frame holding that element is covered or scrolled out of view.' } : { x: injection.args[1].x + 100, y: injection.args[1].y + 200 }));
        // The pointer is over the element only if it was sent to where the element really ended up.
        if (source.includes('.hovered(')) return each(() => !measuredWhileMoving);
        if (source.includes('.oneLine(')) return each(() => page.oneLine);
        if (source.includes('.focused(') || source.includes('.frameFocused(')) return each(() => page.focused);
        if (source.includes('.select(')) return each(() => (injection.args[1] === 'no such option' ? { error: 'No such option.' } : { text: injection.args[1] }));
        if (source.includes('__webHandsText')) return each((frame) => ({ title: 'Fake page', url: frame.reports ?? frame.url, text: `text of ${frame.url}`, total: 9 }));
        return each((frame) => ({ token: `t${frame.frameId}`, title: 'Fake page', url: frame.reports ?? frame.url, scroll, lines: [{ depth: 0, text: `button "in ${frame.url}"`, ref: 1 }] }));
      },
    },
    storage: {
      session: store(session),
      local: { ...store(local), setAccessLevel: async (options: { accessLevel: unknown }) => void (accessLevel = options.accessLevel) },
    },
  };
  /** Where each link ref leads, for tab_navigate with a ref. */
  const links = new Map<number, string>([
    [1, 'https://c.example/next'],
    [2, 'javascript:alert(1)'],
  ]);

  vm.runInNewContext(readFileSync(built('extension/background.js'), 'utf8'), {
    chrome,
    URL, // web APIs: a bare vm context does not have them
    crypto,
    // The worker detaches the debugger after 20 idle seconds. Tests do not wait that long: that one delay is 1.5 seconds here.
    setTimeout: (run: () => void, ms?: number) => {
      if (ms === 4_000) return setTimeout(run, 150); // how long tab_close waits for a tab that does not close
      if (ms !== 20_000) return setTimeout(run, ms);
      // Not allowed to keep the test process alive: while a dialog stays open this timer renews itself for ever.
      return setTimeout(run, 1500).unref();
    },
    clearTimeout,
    history: { go() {} },
    navigator: { userAgent: 'Chrome/158.0.0.0 (test)' },
    console: { log() {}, warn() {} },
  });

  let lastId = 0;
  const replies = () => sent.filter((message): message is ExtReply => typeof message.id === 'number');
  /** Sends a tool call as the host would, without waiting for the answer. */
  const startTool = (sessionId: string, tool: string, args: Record<string, unknown> = {}) => {
    const id = ++lastId;
    port.onMessage.fire({ id, session: sessionId, tool, args });
    return until(() => replies().some((reply) => reply.id === id), `a reply to ${tool}`).then(() => replies().find((reply) => reply.id === id)!);
  };
  const result = async (sessionId: string, tool: string, args: Record<string, unknown> = {}) => {
    const reply = await startTool(sessionId, tool, args);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result as any;
  };
  /** The reason a call was refused; fails the test if it was not. */
  const refusal = async (sessionId: string, tool: string, args: Record<string, unknown> = {}) => {
    const reply = await startTool(sessionId, tool, args);
    if (reply.ok) throw new Error(`${tool} ${JSON.stringify(args)} was allowed, but must be refused`);
    return reply.error;
  };

  /** rules.json arriving from the host. */
  const pushRules = (rules: object | string | null, stamp = `stamp-${Math.random()}`) =>
    port.onMessage.fire({ rules: { text: rules === null || typeof rules === 'string' ? rules : JSON.stringify(rules), stamp } });
  /** Rules that are already in force and match the file: no question is asked. */
  const withRules = (sites: Record<string, string>, fallback = 'ask') => {
    local.inForce = { default: fallback, sites };
    pushRules({ default: fallback, sites });
  };

  /** The question shown in the one open confirmation window, as its page would load it. */
  const question = async (): Promise<{ id: string; prompt: any }> => {
    await until(() => windows.size > 0, 'a confirmation window');
    const url = [...windows.values()].at(-1)!;
    const id = url.split('#')[1]!;
    let prompt: unknown;
    onMessage.fire({ id, type: 'load' }, { id: EXTENSION_ID, url }, (value: unknown) => (prompt = structuredClone(value)));
    return { id, prompt };
  };
  /** Presses a button in the open confirmation window. */
  const answer = async (choice: string) => {
    const { id } = await question();
    onMessage.fire({ id, type: 'answer', answer: choice }, { id: EXTENSION_ID, url: `${origin}/confirm.html#${id}` }, () => {});
  };
  /** The user closes the confirmation window without choosing. */
  const closeWindow = async () => {
    await question();
    await chrome.windows.remove([...windows.keys()].at(-1)!);
  };
  const saved = () => sent.filter((message) => message.save).map((message) => message.save);
  const events = () => sent.filter((message) => message.event).map((message) => message.event);

  return {
    chrome, port, tabs, frames, redirects, windows, connections, injections, navigations, onUpdated, onMessage, local, links,
    startTool, result, refusal, pushRules, withRules, question, answer, closeWindow, saved, events,
    accessLevel: () => accessLevel,
    commands, debugging, attaches, page, session, reloads, disk, onTabCreated, onDebugEvent, sent,
    /** The user presses "Cancel" on Chrome's debugging bar. */
    cancelDebugging: (tabId: number) => {
      debugging.delete(tabId);
      onDetach.fire({ tabId }, 'canceled_by_user');
    },
  };
}
