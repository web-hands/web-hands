// Extension service worker. This is where calls from the agent are checked and carried out.
// Permissions are added to manifest.json only when a feature needs them.
import { mergeFrames, parseRef, type FrameResult } from '../shared/frames.js';
import { HOST_NAME, isRecord, type ExtReply, type FrameSnapshot, type PageText, type Scroll, type Status, type TabInfo } from '../shared/protocol.js';
import { checkUrl } from '../shared/url.js';

// ---- Connection to the native host -------------------------------------------------------------

let port: chrome.runtime.Port | undefined;

function showStatus(problem?: string): void {
  void chrome.action.setBadgeText({ text: problem ? '!' : '' });
  void chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  void chrome.action.setTitle({ title: problem ? `web-hands: not connected (${problem})` : 'web-hands: connected' });
}

function connect(): void {
  if (port) return;
  const opened = chrome.runtime.connectNative(HOST_NAME);
  port = opened;
  showStatus();
  opened.onMessage.addListener((message: unknown) => {
    if (!isRecord(message) || typeof message.id !== 'number') return;
    const id = message.id;
    void handle(message)
      .then((result): ExtReply => ({ id, ok: true, result }))
      .catch((error: unknown): ExtReply => ({ id, ok: false, error: error instanceof Error ? error.message : String(error) }))
      .then((reply) => opened.postMessage(reply));
  });
  opened.onDisconnect.addListener(() => {
    // Chrome's message tells the cases apart: host not installed, this extension's id not allowed, or host exited.
    const reason = chrome.runtime.lastError?.message ?? 'host exited';
    port = undefined;
    showStatus(reason);
    console.warn('web-hands: native host disconnected:', reason);
  });
}

// An open native port keeps this worker alive. Without one Chrome stops the worker after 30 idle
// seconds, so an alarm wakes it to try again (for example after `npm run setup` is run later).
connect();
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
void chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);

// ---- Which session opened which tab ------------------------------------------------------------

// The agent only ever sees tabs it opened, and each session only its own. Kept in session storage
// so the record survives a worker restart but not a browser restart.
type Owners = Record<string, string>; // tab id → session

let ownersLock: Promise<unknown> = Promise.resolve();

/** Reads the record, lets `change` edit it, and saves it. Calls run one at a time. */
function withOwners<T>(change: (owners: Owners) => T | Promise<T>): Promise<T> {
  const run = ownersLock.then(async () => {
    const stored = await chrome.storage.session.get('owners');
    const owners: Owners = isRecord(stored.owners) ? (stored.owners as Owners) : {};
    const result = await change(owners);
    await chrome.storage.session.set({ owners });
    return result;
  });
  ownersLock = run.catch(() => {});
  return run;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void withOwners((owners) => {
    delete owners[tabId];
  });
});

function describe(tab: chrome.tabs.Tab): TabInfo {
  if (tab.id === undefined) throw new Error('Tab has no id');
  return { id: tab.id, title: tab.title ?? '', url: tab.url || tab.pendingUrl || '' };
}

// Every session's tabs sit in a tab group named "web-hands", so the user can see at a glance which
// tabs the agent is using. Grouping is cosmetic: if it fails the tab is still opened and tracked.
async function addToGroup(session: string, tabId: number): Promise<void> {
  try {
    const stored = await chrome.storage.session.get('groups');
    const groups: Record<string, number> = isRecord(stored.groups) ? (stored.groups as Record<string, number>) : {};
    const existing = groups[session];
    let groupId: number;
    try {
      groupId = await chrome.tabs.group(existing === undefined ? { tabIds: tabId } : { tabIds: tabId, groupId: existing });
    } catch {
      groupId = await chrome.tabs.group({ tabIds: tabId }); // the old group is gone: all its tabs were closed
    }
    await chrome.tabGroups.update(groupId, { title: 'web-hands', color: 'orange' });
    groups[session] = groupId;
    await chrome.storage.session.set({ groups });
  } catch (error) {
    console.warn('web-hands: could not group tab', error);
  }
}

/** Waits until the tab has finished loading, or 15 seconds, whichever comes first. */
async function loaded(tabId: number): Promise<chrome.tabs.Tab> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' || Date.now() > deadline) return tab;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Starts a navigation with `start` and waits until the tab has loaded the result. Listening begins
 * before the navigation does: asking for the tab's status right afterwards would still show the
 * old page as "complete". Returns whether anything happened at all.
 */
async function navigated(tabId: number, start: () => Promise<unknown>): Promise<boolean> {
  const before = (await chrome.tabs.get(tabId)).url;
  let loading = false;
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  const listener = (id: number, change: { status?: string }) => {
    if (id !== tabId) return;
    if (change.status === 'loading') loading = true;
    if (change.status === 'complete' && loading) finish();
  };
  chrome.tabs.onUpdated.addListener(listener);
  // A move within the same document (a #fragment, or a single-page app's own history) loads nothing.
  const quiet = setTimeout(() => !loading && finish(), 1000);
  const limit = setTimeout(finish, 15_000);
  try {
    await start();
    await done;
  } finally {
    chrome.tabs.onUpdated.removeListener(listener);
    clearTimeout(quiet);
    clearTimeout(limit);
  }
  return loading || (await chrome.tabs.get(tabId)).url !== before;
}

// ---- The gate ----------------------------------------------------------------------------------

/**
 * Every tool that names a tab goes through here before it does anything. A session may only use
 * tabs it opened itself; tabs the user opened, and other sessions' tabs, are refused.
 */
async function ownTab(session: string, tabId: unknown): Promise<chrome.tabs.Tab & { id: number }> {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId)) throw new Error('tab must be a tab id from tabs_list');
  const owner = await withOwners((owners) => owners[tabId]);
  if (owner !== session) throw new Error(`Tab ${tabId} is not one of this session's tabs. Use tabs_list to see them.`);
  try {
    return (await chrome.tabs.get(tabId)) as chrome.tabs.Tab & { id: number };
  } catch {
    throw new Error(`Tab ${tabId} has been closed.`);
  }
}

/** For tools that touch the page itself: the tab must be this session's and must be showing an http(s) page right now. */
async function ownPage(session: string, tabId: unknown): Promise<number> {
  const tab = await ownTab(session, tabId);
  const checked = checkUrl(tab.url);
  if (!checked.ok) throw new Error(`Tab ${tab.id} is not showing a web page (${checked.error}).`);
  return tab.id;
}

// ---- Reading pages -----------------------------------------------------------------------------

type Target = { tabId: number; allFrames: true } | { tabId: number; frameIds: number[] };

/** Runs `func` in each target frame and returns the frames that answered. No `world` is given, so
 *  it runs in the extension's isolated world, never in the page's own. */
async function run<T, A extends unknown[]>(target: Target, func: (...args: A) => T, args: A) {
  const results = await chrome.scripting.executeScript({ target, func: func as (...args: unknown[]) => unknown, args });
  return results.filter((frame) => frame.result !== null && frame.result !== undefined).map((frame) => ({ frameId: frame.frameId, result: frame.result as T }));
}

async function snapshot(tabId: number, all: boolean) {
  const target: Target = { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: ['snapshot.js'] });
  await run(target, () => (globalThis as any).__webHands.announce() as void, []);
  const frames = await run(target, (whole: boolean) => (globalThis as any).__webHands.snapshot(whole) as FrameSnapshot, [all]);
  return mergeFrames(frames.map((frame): FrameResult => ({ frameId: frame.frameId, snapshot: frame.result })));
}

async function text(tabId: number, all: boolean): Promise<PageText> {
  const target: Target = { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: ['text.js'] });
  const frames = await run(target, (whole: boolean) => (globalThis as any).__webHandsText(whole) as PageText, [all]);
  const top = frames.find((frame) => frame.frameId === 0)?.result;
  if (!top) throw new Error('The page did not answer. It may still be loading, or Chrome does not allow extensions on it.');
  // Some sites keep the article in an iframe and leave the outer page almost empty. Take a frame
  // over the top page only when it has clearly more text.
  let best = top;
  for (const frame of frames) if (frame.result.text.length > best.text.length * 2) best = frame.result;
  return best === top ? top : { title: best.title || top.title, url: top.url, text: `(text taken from the frame ${best.url})\n\n${best.text}`, total: best.total };
}

async function scroll(tabId: number, args: Record<string, unknown>): Promise<Scroll> {
  let frameId = 0;
  let to: string | number;
  if (args.ref !== undefined) {
    const ref = parseRef(args.ref);
    if (!ref) throw new Error('ref must look like e12 or f3e12, as shown in a snapshot');
    frameId = ref.frameId;
    to = ref.ref;
  } else if (typeof args.to === 'string' && ['up', 'down', 'top', 'bottom'].includes(args.to)) {
    to = args.to;
  } else {
    throw new Error('Give either to (up, down, top, bottom) or ref');
  }
  const target: Target = { tabId, frameIds: [frameId] };
  await chrome.scripting.executeScript({ target, files: ['snapshot.js'] });
  const [frame] = await run(target, (where: string | number) => (globalThis as any).__webHands.scroll(where) as Scroll | { error: string }, [to]);
  if (!frame) throw new Error('That frame is no longer on the page. Take a new snapshot.');
  if ('error' in frame.result) throw new Error(frame.result.error);
  return frame.result;
}

// ---- Tools -------------------------------------------------------------------------------------

async function handle(request: Record<string, unknown>): Promise<unknown> {
  const { session, tool } = request;
  const args = isRecord(request.args) ? request.args : {};
  if (typeof session !== 'string' || typeof tool !== 'string') throw new Error('Malformed request');

  switch (tool) {
    case 'status': {
      const status: Status = { extension: chrome.runtime.getManifest().version, browser: navigator.userAgent };
      return status;
    }
    case 'tab_open': {
      const checked = checkUrl(args.url);
      if (!checked.ok) throw new Error(checked.error);
      // Opened in the background: the tab the user is looking at does not change.
      const tab = await chrome.tabs.create({ url: checked.url, active: false });
      const { id } = describe(tab);
      await withOwners((owners) => {
        owners[id] = session;
      });
      await addToGroup(session, id);
      return describe(await loaded(id));
    }
    case 'tab_navigate': {
      if (args.url !== undefined) {
        const tab = await ownTab(session, args.tab);
        const checked = checkUrl(args.url);
        if (!checked.ok) throw new Error(checked.error);
        await navigated(tab.id, () => chrome.tabs.update(tab.id, { url: checked.url }));
        return describe(await chrome.tabs.get(tab.id));
      }
      if (args.ref !== undefined) {
        // Follow a link by reading its address and navigating there: the address goes through the
        // same check as one typed by the agent, and nothing on the page is clicked.
        const tabId = await ownPage(session, args.tab);
        const ref = parseRef(args.ref);
        if (!ref) throw new Error('ref must look like e12 or f3e12, as shown in a snapshot');
        const target: Target = { tabId, frameIds: [ref.frameId] };
        await chrome.scripting.executeScript({ target, files: ['snapshot.js'] });
        const [frame] = await run(target, (n: number) => (globalThis as any).__webHands.link(n) as { href: string } | { error: string }, [ref.ref]);
        if (!frame) throw new Error('That frame is no longer on the page. Take a new snapshot.');
        if ('error' in frame.result) throw new Error(frame.result.error);
        const checked = checkUrl(frame.result.href);
        if (!checked.ok) throw new Error(checked.error);
        await navigated(tabId, () => chrome.tabs.update(tabId, { url: checked.url }));
        return describe(await chrome.tabs.get(tabId));
      }
      if (args.to !== 'back' && args.to !== 'forward') throw new Error('Give one of url, ref (a link), or to (back or forward)');
      // chrome.tabs.goBack will not do: Chrome skips history entries the user never interacted
      // with, which is every page the agent opened. The page's own history object has no such rule.
      const tabId = await ownPage(session, args.tab);
      const steps = args.to === 'back' ? -1 : 1;
      const moved = await navigated(tabId, () => run({ tabId, frameIds: [0] }, (by: number) => history.go(by), [steps]));
      if (!moved) throw new Error(`There is no page to go ${args.to} to in this tab's history.`);
      return describe(await chrome.tabs.get(tabId));
    }
    case 'tab_close': {
      const tab = await ownTab(session, args.tab);
      await chrome.tabs.remove(tab.id);
      await withOwners((owners) => {
        delete owners[tab.id];
      });
      return describe(tab);
    }
    case 'tabs_list':
      return withOwners(async (owners) => {
        const tabs: TabInfo[] = [];
        for (const [tabId, owner] of Object.entries(owners)) {
          if (owner !== session) continue;
          try {
            tabs.push(describe(await chrome.tabs.get(Number(tabId))));
          } catch {
            delete owners[tabId]; // closed while the worker was asleep
          }
        }
        return tabs;
      });
    case 'page_snapshot':
      return snapshot(await ownPage(session, args.tab), args.all === true);
    case 'page_text':
      return text(await ownPage(session, args.tab), args.all === true);
    case 'page_scroll':
      return scroll(await ownPage(session, args.tab), args);
    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}
