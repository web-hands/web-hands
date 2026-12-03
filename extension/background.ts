// Extension service worker. This is where calls from the agent are checked and carried out.
// Permissions are added to manifest.json only when a feature needs them.
import { mergeFrames, parseRef, type FrameResult } from '../shared/frames.js';
import { HOST_NAME, isRecord, type ExtReply, type FrameSnapshot, type PageSnapshot, type PageText, type RulesPush, type Scroll, type Status, type TabInfo } from '../shared/protocol.js';
import { hostOf } from '../shared/rules.js';
import { checkUrl } from '../shared/url.js';
import { levelOf, onRulesPush, permit, readable, rulesSettled, rulesStatus, setNotifier } from './permits.js';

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
  setNotifier((notice) => opened.postMessage(notice));
  opened.onMessage.addListener((message: unknown) => {
    if (!isRecord(message)) return;
    if (isRecord(message.rules)) return onRulesPush(message.rules as RulesPush['rules']);
    if (typeof message.id !== 'number') return;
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

/** For tools that touch the page itself: the tab must be this session's, and the rules must allow the site it is showing right now. */
async function ownPage(session: string, tabId: unknown): Promise<number> {
  const tab = await ownTab(session, tabId);
  await permit(tab.url);
  return tab.id;
}

/** What the agent is told about a tab. The title comes from the page, so it is left out unless the rules allow reading that site. */
async function show(tab: chrome.tabs.Tab): Promise<TabInfo> {
  const info = describe(tab);
  if (await readable(info.url)) return info;
  const { host, level } = await levelOf(info.url);
  const hidden = host === undefined ? 'not a web page' : level === 'block' ? `${host} is blocked by the user's rules` : `${host} has not been allowed by the user`;
  return { id: info.id, title: '', url: info.url, hidden };
}

/** After a tab has moved: the page it ended on may not be the one asked for (a redirect, or history). Ask about a new site, then report. */
async function arrived(tabId: number): Promise<TabInfo> {
  const tab = await chrome.tabs.get(tabId);
  await permit(tab.url).catch(() => {}); // refusal is not an error here: the tab is reported with its title hidden
  return show(await chrome.tabs.get(tabId));
}

// ---- Reading pages -----------------------------------------------------------------------------

type Target = { tabId: number; documentIds: string[] };

/** Runs `func` in each target document and returns the frames that answered. No `world` is given,
 *  so it runs in the extension's isolated world, never in the page's own. */
async function run<T, A extends unknown[]>(target: Target, func: (...args: A) => T, args: A) {
  const results = await chrome.scripting.executeScript({ target, func: func as (...args: unknown[]) => unknown, args });
  return results.filter((frame) => frame.result !== null && frame.result !== undefined).map((frame) => ({ frameId: frame.frameId, result: frame.result as T }));
}

type Frames = { documents: Map<number, string>; skipped: Set<string> };

/**
 * The frames of a tab the rules allow reading, each pinned to the exact document it holds now: a
 * script sent to a document cannot land in whatever the frame navigates to next. A frame from a
 * site that is blocked or not decided is left out, along with everything inside it; the user is
 * not asked about sites that are merely embedded.
 */
async function readableFrames(tabId: number): Promise<Frames> {
  const all = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const byId = new Map(all.map((frame) => [frame.frameId, frame]));
  const skipped = new Set<string>();
  const verdicts = new Map<number, Promise<boolean>>();
  const allowed = (frameId: number): Promise<boolean> => {
    let verdict = verdicts.get(frameId);
    if (!verdict) {
      verdict = (async () => {
        const frame = byId.get(frameId);
        if (!frame) return false;
        if (frame.frameId !== 0 && !(await allowed(frame.parentFrameId))) return false;
        const host = hostOf(frame.url);
        // A blank or srcdoc frame is written by the page that contains it.
        if (host === undefined) return frame.frameId !== 0 && (frame.url === 'about:blank' || frame.url === 'about:srcdoc');
        if (await readable(frame.url)) return true;
        skipped.add(host);
        return false;
      })();
      verdicts.set(frameId, verdict);
    }
    return verdict;
  };
  const documents = new Map<number, string>();
  for (const frame of all) if (frame.documentId && (await allowed(frame.frameId))) documents.set(frame.frameId, frame.documentId);
  if (!documents.has(0)) throw new Error('This tab is not showing a page the rules allow reading.');
  return { documents, skipped };
}

/** Drops answers from frames that turn out to be on a site the rules do not allow: a last check on what each frame says its own address is. */
async function onlyReadable<T extends { url: string }>(frames: { frameId: number; result: T }[], skipped: Set<string>) {
  const kept: { frameId: number; result: T }[] = [];
  for (const frame of frames) {
    const host = hostOf(frame.result.url);
    if (host === undefined || (await readable(frame.result.url))) kept.push(frame);
    else skipped.add(host);
  }
  if (!kept.some((frame) => frame.frameId === 0)) throw new Error('The page changed while it was being read. Try again.');
  return kept;
}

const withSkipped = <T extends object>(result: T, skipped: Set<string>): T => (skipped.size === 0 ? result : { ...result, skipped: [...skipped] });

/** A page with ads swaps frames all the time, and a script sent to a document that has just gone fails the whole call. One more try, with a fresh list of frames. */
async function twice<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    return read();
  }
}

async function snapshot(tabId: number, all: boolean): Promise<PageSnapshot> {
  const { documents, skipped } = await readableFrames(tabId);
  const target: Target = { tabId, documentIds: [...documents.values()] };
  await chrome.scripting.executeScript({ target, files: ['snapshot.js'] });
  await run(target, () => (globalThis as any).__webHands.announce() as void, []);
  const frames = await onlyReadable(await run(target, (whole: boolean) => (globalThis as any).__webHands.snapshot(whole) as FrameSnapshot, [all]), skipped);
  return withSkipped(mergeFrames(frames.map((frame): FrameResult => ({ frameId: frame.frameId, snapshot: frame.result }))), skipped);
}

async function text(tabId: number, all: boolean): Promise<PageText> {
  const { documents, skipped } = await readableFrames(tabId);
  const target: Target = { tabId, documentIds: [...documents.values()] };
  await chrome.scripting.executeScript({ target, files: ['text.js'] });
  const frames = await onlyReadable(await run(target, (whole: boolean) => (globalThis as any).__webHandsText(whole) as PageText, [all]), skipped);
  const top = frames.find((frame) => frame.frameId === 0)!.result;
  // Some sites keep the article in an iframe and leave the outer page almost empty. Take a frame
  // over the top page only when it has clearly more text.
  let best = top;
  for (const frame of frames) if (frame.result.text.length > best.text.length * 2) best = frame.result;
  const result = best === top ? top : { title: best.title || top.title, url: top.url, text: `(text taken from the frame ${best.url})\n\n${best.text}`, total: best.total };
  return withSkipped(result, skipped);
}

/** One frame of a tab, by the frame number in a ref, if the rules allow reading it. */
async function frameOf(tabId: number, ref: unknown): Promise<{ target: Target; ref: number }> {
  const parsed = parseRef(ref);
  if (!parsed) throw new Error('ref must look like e12 or f3e12, as shown in a snapshot');
  const documentId = (await readableFrames(tabId)).documents.get(parsed.frameId);
  if (documentId === undefined) throw new Error('That frame is no longer on the page, or the rules do not allow it. Take a new snapshot.');
  const target: Target = { tabId, documentIds: [documentId] };
  await chrome.scripting.executeScript({ target, files: ['snapshot.js'] });
  return { target, ref: parsed.ref };
}

async function scroll(tabId: number, args: Record<string, unknown>): Promise<Scroll> {
  let where: { target: Target; ref: number | string };
  if (args.ref !== undefined) {
    where = await frameOf(tabId, args.ref);
  } else if (typeof args.to === 'string' && ['up', 'down', 'top', 'bottom'].includes(args.to)) {
    where = { ...(await frameOf(tabId, 'e0')), ref: args.to };
  } else {
    throw new Error('Give either to (up, down, top, bottom) or ref');
  }
  const [frame] = await run(where.target, (to: string | number) => (globalThis as any).__webHands.scroll(to) as Scroll | { error: string }, [where.ref]);
  if (!frame) throw new Error('That frame is no longer on the page. Take a new snapshot.');
  if ('error' in frame.result) throw new Error(frame.result.error);
  return frame.result;
}

// ---- Tools -------------------------------------------------------------------------------------

async function handle(request: Record<string, unknown>): Promise<unknown> {
  const { session, tool } = request;
  const args = isRecord(request.args) ? request.args : {};
  if (typeof session !== 'string' || typeof tool !== 'string') throw new Error('Malformed request');

  if (tool === 'status') {
    const status: Status = { extension: chrome.runtime.getManifest().version, browser: navigator.userAgent, rules: rulesStatus() };
    return status;
  }
  // A change to rules.json that is waiting for the user's approval is settled before anything else is judged.
  await rulesSettled();

  switch (tool) {
    case 'tab_open': {
      const checked = checkUrl(args.url);
      if (!checked.ok) throw new Error(checked.error);
      await permit(checked.url);
      // Opened in the background: the tab the user is looking at does not change.
      const tab = await chrome.tabs.create({ url: checked.url, active: false });
      const { id } = describe(tab);
      await withOwners((owners) => {
        owners[id] = session;
      });
      await addToGroup(session, id);
      await loaded(id);
      return arrived(id);
    }
    case 'tab_navigate': {
      if (args.url !== undefined) {
        const tab = await ownTab(session, args.tab);
        const checked = checkUrl(args.url);
        if (!checked.ok) throw new Error(checked.error);
        await permit(checked.url);
        await navigated(tab.id, () => chrome.tabs.update(tab.id, { url: checked.url }));
        return arrived(tab.id);
      }
      if (args.ref !== undefined) {
        // Follow a link by reading its address and navigating there: the address goes through the
        // same checks as one typed by the agent, and nothing on the page is clicked.
        const tabId = await ownPage(session, args.tab);
        const { target, ref } = await frameOf(tabId, args.ref);
        const [frame] = await run(target, (n: number) => (globalThis as any).__webHands.link(n) as { href: string } | { error: string }, [ref]);
        if (!frame) throw new Error('That frame is no longer on the page. Take a new snapshot.');
        if ('error' in frame.result) throw new Error(frame.result.error);
        const checked = checkUrl(frame.result.href);
        if (!checked.ok) throw new Error(checked.error);
        await permit(checked.url);
        await navigated(tabId, () => chrome.tabs.update(tabId, { url: checked.url }));
        return arrived(tabId);
      }
      if (args.to !== 'back' && args.to !== 'forward') throw new Error('Give one of url, ref (a link), or to (back or forward)');
      // chrome.tabs.goBack will not do: Chrome skips history entries the user never interacted
      // with, which is every page the agent opened. The page's own history object has no such rule.
      const tabId = await ownPage(session, args.tab);
      const { target } = await frameOf(tabId, 'e0');
      const steps = args.to === 'back' ? -1 : 1;
      const moved = await navigated(tabId, () => run(target, (by: number) => history.go(by), [steps]));
      if (!moved) throw new Error(`There is no page to go ${args.to} to in this tab's history.`);
      return arrived(tabId);
    }
    case 'tab_close': {
      const tab = await ownTab(session, args.tab);
      await chrome.tabs.remove(tab.id);
      await withOwners((owners) => {
        delete owners[tab.id];
      });
      return { id: tab.id };
    }
    case 'tabs_list':
      return withOwners(async (owners) => {
        const tabs: TabInfo[] = [];
        for (const [tabId, owner] of Object.entries(owners)) {
          if (owner !== session) continue;
          try {
            tabs.push(await show(await chrome.tabs.get(Number(tabId))));
          } catch {
            delete owners[tabId]; // closed while the worker was asleep
          }
        }
        return tabs;
      });
    case 'page_snapshot':
      return ownPage(session, args.tab).then((tabId) => twice(() => snapshot(tabId, args.all === true)));
    case 'page_text':
      return ownPage(session, args.tab).then((tabId) => twice(() => text(tabId, args.all === true)));
    case 'page_scroll':
      return scroll(await ownPage(session, args.tab), args);
    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}
