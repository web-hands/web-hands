// Extension service worker. This is where calls from the agent are checked and carried out.
// Permissions are added to manifest.json only when a feature needs them.
import { mergeFrames, parseRef, type FrameResult } from '../shared/frames.js';
import { HOST_NAME, isRecord, type ExtReply, type Acted, type Closing, type FileInfo, type FileReply, type FrameSnapshot, type LogReply, type PageSnapshot, type PageText, type RulesPush, type Scroll, type Status, type TabInfo } from '../shared/protocol.js';
import { hostOf } from '../shared/rules.js';
import { checkUrl } from '../shared/url.js';
import { chooserSince, dialogOn, dialogOpens, onUserStop, send, stopCount, wasUsedOn } from './debugger.js';
import { askBeforeWriting, forgetUploadFolder, levelOf, onRulesPush, overview, permit, permitUpload, permitWrite, profileName, readable, renameProfile, rulesSettled, rulesStatus, setNotifier, usedRulesFile, withdrawAllowances } from './permits.js';

// "Cancel" on Chrome's debugging bar is the user saying stop: nothing may be written anywhere until they allow it again.
onUserStop(() => void withdrawAllowances('the user cancelled debugging'));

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
  // The host does nothing until it knows which profile this is: the name decides which rules file applies.
  void profileName().then((name) => port === opened && opened.postMessage({ profile: name }));
  opened.onMessage.addListener((message: unknown) => {
    if (!isRecord(message)) return;
    if (isRecord(message.rules)) return onRulesPush(message.rules as RulesPush['rules']);
    if (isRecord(message.file)) return fileAnswered((message as FileReply).file);
    if (isRecord(message.log)) return logAnswered((message as LogReply).log);
    if (typeof message.id !== 'number') return;
    const id = message.id;
    void handle(message)
      .then((result): ExtReply => ({ id, ok: true, result }))
      .catch((error: unknown): ExtReply => ({ id, ok: false, error: error instanceof Error ? error.message : String(error) }))
      .then(async (reply) => {
        const site = await siteOf(message).catch(() => undefined);
        opened.postMessage(site === undefined ? reply : { ...reply, site });
      });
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

// ---- Asking the host about a file ----------------------------------------------------------------

const files = new Map<string, { resolve(info: FileInfo): void; reject(error: Error): void }>();

/** What the path the agent gave really points at, according to the host: symbolic links followed, and the size. */
function describeFile(path: string): Promise<FileInfo> {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error('The native host is not connected.'));
    const id = crypto.randomUUID();
    files.set(id, { resolve, reject });
    port.postMessage({ file: { id, path } });
    setTimeout(() => files.delete(id) && reject(new Error('The native host did not answer about the file.')), 5000);
  });
}

function fileAnswered(answer: FileReply['file']): void {
  const waiting = files.get(answer.id);
  if (!waiting) return;
  files.delete(answer.id);
  if (answer.ok) waiting.resolve(answer.info);
  else waiting.reject(new Error(answer.error));
}

/**
 * For the activity log: the site of the tab a call named, once the call is over. Only for a tab
 * that belongs to the calling session, so naming someone else's tab gets nothing written down
 * about it. A site name only, never anything from the page.
 */
async function siteOf(request: Record<string, unknown>): Promise<string | undefined> {
  const tabId = isRecord(request.args) ? request.args.tab : undefined;
  if (typeof tabId !== 'number' || typeof request.session !== 'string') return undefined;
  if ((await withOwners((owners) => owners[tabId])) !== request.session) return undefined;
  return hostOf((await chrome.tabs.get(tabId)).url);
}

// ---- The activity page ----------------------------------------------------------------------------
//
// Clicking the extension's icon shows what the agent has been doing, what was refused, and which
// sites are open to it right now. The page only reads; its buttons only withdraw permission.

const logs = new Map<string, (log: LogReply['log'] | undefined) => void>();

function recentLog(limit: number): Promise<LogReply['log'] | undefined> {
  return new Promise((resolve) => {
    if (!port) return resolve(undefined);
    const id = crypto.randomUUID();
    logs.set(id, resolve);
    port.postMessage({ log: { id, limit } });
    setTimeout(() => logs.delete(id) && resolve(undefined), 3000);
  });
}

function logAnswered(log: LogReply['log']): void {
  const resolve = logs.get(log.id);
  logs.delete(log.id);
  resolve?.(log);
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  // Only this extension's own activity page is answered. Content scripts can send messages too, and they run inside web pages.
  if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('panel.html')) return undefined;
  const request = isRecord(message) ? message.panel : undefined;
  if (request === 'load') {
    void Promise.all([overview(), recentLog(300)]).then(([state, log]) => respond({ connected: port !== undefined, ...state, log }));
    return true; // the answer comes later
  }
  if (request === 'rename') {
    void renameProfile((message as Record<string, unknown>).name).then((error) => respond(error ?? null));
    return true;
  }
  if (request === 'stop') {
    void withdrawAllowances('the user pressed "withdraw" on the activity page').then(() => respond(true));
    return true;
  }
  // Both of these only take permission away.
  if (request === 'ask-first') {
    void askBeforeWriting((message as Record<string, unknown>).site).then(() => respond(true));
    return true;
  }
  if (request === 'forget-folder') {
    void forgetUploadFolder((message as Record<string, unknown>).site, (message as Record<string, unknown>).folder).then(() => respond(true));
    return true;
  }
  return undefined;
});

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

// A tab opened by one of the agent's tabs (a link that opens a new tab, a pop-up) joins the same
// session, so the agent can follow where its own click led. The rules apply to it like any tab.
// Chrome says which tab the navigation came from. (A new tab's "opener" is not that: it is the
// tab the user happens to be looking at, which is never the agent's background tab.)
const newlyOpened = new Map<string, number[]>();
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId: id }) => {
  void withOwners((owners) => {
    const session = owners[sourceTabId];
    if (session === undefined) return undefined;
    owners[id] = session;
    newlyOpened.set(session, [...(newlyOpened.get(session) ?? []), id]);
    return session;
  }).then((session) => (session === undefined ? undefined : addToGroup(session, id)));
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
async function navigated(tabId: number, start: () => Promise<unknown>, quietMs = 1000): Promise<boolean> {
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
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const limit = setTimeout(finish, 15_000);
  try {
    await start();
    // A move within the same document (a #fragment, or a single-page app's own history) loads
    // nothing. The wait for a load to begin is counted from when `start` has finished, however
    // long it took: a click is several steps, and counting from before it would give up too soon.
    quiet = setTimeout(() => !loading && finish(), quietMs);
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
  // While a dialog is open the page answers nothing: every script sent to it would just wait.
  if (dialogOn(tab.id)) throw new Error('A dialog is open on this page and blocks it. tabs_list shows what it says. Answer it with page_click, giving dialog (accept or dismiss) instead of ref.');
  return tab.id;
}

/** What the agent is told about a tab. The title comes from the page, so it is left out unless the rules allow reading that site. */
async function show(tab: chrome.tabs.Tab): Promise<TabInfo> {
  const info = describe(tab);
  const dialog = dialogOn(info.id);
  if (await readable(info.url)) return dialog ? { ...info, dialog } : info;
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

type Frames = {
  /** Frames the rules allow, by frame id, each with the id of the exact document it holds now. */
  documents: Map<number, string>;
  /** Sites whose frames were left out. */
  skipped: Set<string>;
  /** How many frames were left out for any reason, including frames that are not web pages. */
  unread: number;
  parents: Map<number, number>;
  urls: Map<number, string>;
};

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
  return {
    documents,
    skipped,
    unread: all.length - documents.size,
    parents: new Map(all.map((frame) => [frame.frameId, frame.parentFrameId])),
    urls: new Map(all.map((frame) => [frame.frameId, frame.url])),
  };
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
  // Chrome draws nothing for a tab nobody is looking at, and a page that loads more "when the end
  // of the list comes into view" finds that out while a frame is drawn. With the debugger attached
  // the tab behaves as if it were in front, so scrolling does what it does for a person. This is
  // why scrolling, alone among the reading tools, shows Chrome's debugging bar.
  await send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  const [frame] = await run(where.target, (to: string | number) => (globalThis as any).__webHands.scroll(to) as Scroll | { error: string }, [where.ref]);
  if (!frame) throw new Error('That frame is no longer on the page. Take a new snapshot.');
  if ('error' in frame.result) throw new Error(frame.result.error);
  // What the scroll set off (the next batch of a feed) arrives over the network. Wait until the
  // page has grown, or two seconds, and report where the page is then.
  const top: Target = { tabId, documentIds: [(await readableFrames(tabId)).documents.get(0)!] };
  let now = frame.result;
  for (let checks = 0; checks < 7; checks++) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const [again] = await run(top, () => (globalThis as any).__webHands.position() as Scroll, []);
    if (!again) break;
    const grew = again.result.height > now.height;
    now = again.result;
    if (grew || (checks >= 1 && now.y + now.viewport < now.height - 50)) break; // grown, or nowhere near the end anyway
  }
  return now;
}

// ---- Writing: clicking and typing ----------------------------------------------------------------
//
// A click is a real mouse event at a pixel, and typed text goes to whatever has the focus. Neither
// is addressed to an element, so before either is sent the element's place is worked out through
// every frame around it, and each frame is asked whether that place (or the focus) is really its.

type Place = {
  tabId: number;
  frameId: number;
  ref: number;
  frames: Frames;
  /** What the confirmation window says about the element. */
  label: string;
  /** For an upload: the file the user approved. */
  file?: FileInfo;
};

const inFrame = (place: { tabId: number; frames: Frames }, frameId: number): Target => ({ tabId: place.tabId, documentIds: [place.frames.documents.get(frameId)!] });

/** Runs `func` in one document and returns its answer; an `{ error }` answer is thrown. */
async function one<T, A extends unknown[]>(target: Target, func: (...args: A) => T | { error: string }, args: A): Promise<T> {
  const [frame] = await run(target, func, args);
  if (!frame) throw new Error('The page changed. Take a new snapshot.');
  const result = frame.result;
  if (typeof result === 'object' && result !== null && 'error' in result) throw new Error((result as { error: string }).error);
  return result as T;
}

/**
 * The gate for everything that changes a page. The tab must be this session's; the rules must
 * allow writing on the page's site and, when the element is inside a frame, on that frame's site
 * as well; and on a `write` site the user is asked. Nothing has been sent to the page when this
 * returns or throws.
 */
async function mayWrite(session: string, tab: unknown, refText: unknown, verb: string, uploadPath?: string): Promise<Place> {
  const tabId = await ownPage(session, tab);
  const parsed = parseRef(refText);
  if (!parsed) throw new Error('ref must look like e12 or f3e12, as shown in a snapshot');
  const frames = await readableFrames(tabId);
  if (!frames.documents.has(parsed.frameId)) throw new Error('That frame is no longer on the page, or the rules do not allow it. Take a new snapshot.');
  const here = { tabId, frames };
  await chrome.scripting.executeScript({ target: inFrame(here, parsed.frameId), files: ['snapshot.js'] });
  const { text: label } = await one(inFrame(here, parsed.frameId), (n: number) => (globalThis as any).__webHands.label(n) as { text: string } | { error: string }, [parsed.ref]);

  // A blank frame has no site of its own: it counts as the nearest frame above it that has one.
  let owner = parsed.frameId;
  while (owner !== 0 && hostOf(frames.urls.get(owner)) === undefined) owner = frames.parents.get(owner) ?? 0;
  const sites = [frames.urls.get(0), frames.urls.get(owner)];
  // An upload starts with a click on the element. If that element is a file field, the click can
  // only ask for a file. If it is anything else (a button said to open one), it is a click like any
  // other and needs the same permission, before the question about the file.
  if (uploadPath === undefined || !label.startsWith('file input ')) await permitWrite(sites, `${uploadPath === undefined ? verb : 'Click (to choose a file)'}: ${label}`);
  const file = uploadPath === undefined ? undefined : await permitUpload(sites, `${verb}: ${label}`, () => describeFile(uploadPath));

  // The user may have taken a while to answer. The page must still be the one that was checked.
  const now = await readableFrames(tabId);
  for (const [frameId, documentId] of frames.documents) {
    if (frameId === 0 || frameId === parsed.frameId) if (now.documents.get(frameId) !== documentId) throw new Error('The page changed while waiting. Take a new snapshot.');
  }
  return { tabId, frameId: parsed.frameId, ref: parsed.ref, frames, label, ...(file ? { file } : {}) };
}

/** The frames from the element's own up to the top, each with the token its parent knows it by. */
async function chain(place: Place): Promise<{ frameId: number; parentId: number; token: string }[]> {
  const steps: { frameId: number; parentId: number; token: string }[] = [];
  for (let frameId = place.frameId; frameId !== 0; ) {
    const parentId = place.frames.parents.get(frameId) ?? 0;
    if (!place.frames.documents.has(parentId)) throw new Error('The frame holding that element could not be located. Take a new snapshot.');
    await chrome.scripting.executeScript({ target: inFrame(place, parentId), files: ['snapshot.js'] });
    await run(inFrame(place, frameId), () => (globalThis as any).__webHands.announce() as void, []);
    const token = await one(inFrame(place, frameId), () => (globalThis as any).__webHands.token() as string, []);
    steps.push({ frameId, parentId, token });
    frameId = parentId;
  }
  return steps;
}

async function click(place: Place): Promise<void> {
  type Point = { x: number; y: number };
  const steps = await chain(place);
  /** Where the element is on the tab right now: its point in its own frame, carried out through each frame around it. */
  const locate = async (): Promise<Point> => {
    let point = await one(inFrame(place, place.frameId), (n: number) => (globalThis as any).__webHands.point(n) as Point | { error: string }, [place.ref]);
    for (const step of steps) {
      point = await one(inFrame(place, step.parentId), (child: string, inner: Point) => (globalThis as any).__webHands.framePoint(child, inner) as Point | { error: string }, [step.token, point]);
    }
    return point;
  };
  // Bringing the element into view scrolls the page, and a scroll that starts inside a frame from
  // another site reaches the pages around it a moment later: a point measured in between is
  // already wrong when it is used. So the pointer is moved to the point first, and the button is
  // pressed only once the page itself reports the pointer over the element.
  for (let tries = 0; ; tries++) {
    const at = await locate();
    await send(place.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
    let over = false;
    for (let checks = 0; checks < 4 && !over; checks++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      over = await one(inFrame(place, place.frameId), (n: number) => (globalThis as any).__webHands.hovered(n) as boolean, [place.ref]);
    }
    if (over) {
      const mouse = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
      await send(place.tabId, 'Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed' });
      await send(place.tabId, 'Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased' });
      return;
    }
    if (tries >= 8) throw new Error('The pointer could not be brought over that element (the page keeps moving, or something is in the way), so it was not clicked. Take a new snapshot.');
  }
}

async function hasFocus(place: Place): Promise<boolean> {
  if (!(await one(inFrame(place, place.frameId), (n: number) => (globalThis as any).__webHands.focused(n) as boolean, [place.ref]))) return false;
  for (const step of await chain(place)) {
    if (!(await one(inFrame(place, step.parentId), (child: string) => (globalThis as any).__webHands.frameFocused(child) as boolean, [step.token]))) return false;
  }
  return true;
}

// The keys page_type can press. Each is what Chrome needs to treat it as that key.
const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

async function press(tabId: number, key: string, commands: string[] = []): Promise<void> {
  const known = KEYS[key];
  if (!known) throw new Error(`key must be one of: ${Object.keys(KEYS).join(', ')}`);
  const event = { key, code: known.code, windowsVirtualKeyCode: known.keyCode, nativeVirtualKeyCode: known.keyCode };
  await send(tabId, 'Input.dispatchKeyEvent', { ...event, type: known.text === undefined ? 'rawKeyDown' : 'keyDown', ...(known.text === undefined ? {} : { text: known.text }), commands });
  await send(tabId, 'Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
}

async function type(place: Place, args: Record<string, unknown>): Promise<void> {
  const text = typeof args.text === 'string' ? args.text : undefined;
  const key = typeof args.key === 'string' ? args.key : undefined;
  if (key !== undefined && !KEYS[key]) throw new Error(`key must be one of: ${Object.keys(KEYS).join(', ')}`);
  if (text !== undefined && text.length > 20_000) throw new Error('text is too long (20,000 characters at most per call)');
  // A line break is typed the way a person makes one: with the Enter key, between the lines.
  const lines = text === undefined ? [] : text.split(/\r\n|\r|\n/);

  // The focus is put on the element with a click, as a person would, and then checked.
  if (!(await hasFocus(place))) {
    await click(place);
    // The focus does not move the instant the click is sent, least of all into a frame from
    // another site, where Chrome passes it between processes. Give it up to a second.
    let focused = false;
    for (let tries = 0; tries < 20 && !(focused = await hasFocus(place)); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    if (!focused) throw new Error('Could not put the cursor in that element, so nothing was typed. Take a new snapshot.');
  }
  // In a one-line field Enter does not start a new line: it sends the form.
  const oneLine = (n: number) => {
    const api = (globalThis as any).__webHands;
    // The page's copy of the script stays for the life of the document, and this one predates the question.
    if (!api.oneLine) return { error: 'This page was loaded before web-hands was updated, so text with line breaks cannot be typed into it yet. Nothing was typed. Type one line per call, or reload the page.' };
    return api.oneLine(n) as boolean;
  };
  if (lines.length > 1 && (await one(inFrame(place, place.frameId), oneLine, [place.ref]))) {
    throw new Error('That field holds one line, so text with line breaks cannot be typed into it. Nothing was typed. To press Enter there, give key.');
  }
  const stops = stopCount();
  if (args.clear === true) {
    // Select everything in the field; what is typed next replaces it.
    await send(place.tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll'] });
    await send(place.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
    if (!text) await press(place.tabId, 'Backspace');
  }
  for (const [index, line] of lines.entries()) {
    // The user pressed Cancel on the debugging bar while the lines were going in: the rest stays out.
    const stopped = () => {
      if (stopCount() !== stops) throw new Error(`The user stopped this after ${index} of ${lines.length} lines. Do not go on unless the user asks you to.`);
    };
    stopped();
    if (index > 0) {
      if (!(await hasFocus(place))) throw new Error(`The cursor left that element after ${index} of ${lines.length} lines, so the rest was not typed. Take a new snapshot.`);
      await press(place.tabId, 'Enter');
      stopped();
    }
    if (line) await send(place.tabId, 'Input.insertText', { text: line });
  }
  if (key !== undefined) {
    if (!(await hasFocus(place))) throw new Error('The cursor left that element, so the key was not pressed. Take a new snapshot.');
    await press(place.tabId, key);
  }
}

async function screenshot(tabId: number): Promise<{ image: string; mimeType: string; url: string }> {
  // A picture shows every frame, including ones the rules do not allow reading.
  const check = async () => {
    const { skipped, unread } = await readableFrames(tabId);
    if (unread > 0) {
      throw new Error(`A screenshot would show frames that may not be read${skipped.size ? ` (from ${[...skipped].join(', ')})` : ''}. Use page_snapshot instead.`);
    }
    return (await chrome.tabs.get(tabId)).url ?? '';
  };
  const url = await check();
  const shot = send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 });
  const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Chrome did not produce a screenshot in time. The tab may need to be visible; use page_snapshot instead.')), 10_000));
  const { data } = await Promise.race([shot, late]);
  // The same checks again: the picture is of whatever the tab showed when it was taken.
  if ((await check()) !== url) throw new Error('The page changed while the screenshot was taken. Try again.');
  return { image: data, mimeType: 'image/jpeg', url };
}

/**
 * Runs an action that may make the page do anything: load another page, open a dialog, open tabs,
 * ask for a file. Returns when the page has settled or a dialog has opened (a dialog freezes the
 * page, and the command that caused it never comes back until the dialog is answered).
 */
async function acted(session: string, tabId: number, action: () => Promise<void>): Promise<Acted> {
  const since = Date.now();
  newlyOpened.delete(session);
  const settled = navigated(tabId, action, 500);
  settled.catch(() => {});
  await Promise.race([settled, dialogOpens(tabId)]);
  const opened = newlyOpened.get(session);
  newlyOpened.delete(session);
  const wantsFile = (await chooserSince(tabId, since, 0)) !== undefined;
  return { ...(await arrived(tabId)), ...(opened?.length ? { opened } : {}), ...(wantsFile ? { wantsFile } : {}) };
}

async function upload(place: Place, file: FileInfo): Promise<void> {
  // The element is clicked like any other. With the debugger attached, Chrome reports that the
  // page wants a file instead of opening the system's file window.
  const since = Date.now();
  await click(place);
  const chooser = await chooserSince(place.tabId, since, 3000);
  if (!chooser) throw new Error('Clicking that element did not ask for a file, so nothing was uploaded. Give the ref of the file field or of the button that opens it. A file field inside a frame from another site is not supported.');

  // The request must come from the frame the user was asked about, not from some other frame that happened to ask at that moment.
  type Tree = { frame: { id: string; url: string }; childFrames?: Tree[] };
  const { frameTree } = await send<{ frameTree: Tree }>(place.tabId, 'Page.getFrameTree');
  const find = (tree: Tree): string | undefined => (tree.frame.id === chooser.frame ? tree.frame.url : tree.childFrames?.map(find).find((url) => url !== undefined));
  if (find(frameTree) !== place.frames.urls.get(place.frameId)) throw new Error('A different frame asked for the file than the one that was approved. Nothing was uploaded.');

  await send(place.tabId, 'DOM.setFileInputFiles', { files: [file.path], backendNodeId: chooser.node });
}

// ---- Tools -------------------------------------------------------------------------------------

/** How long tab_close waits for the tab to go, or for the page to ask whether it may. */
const CLOSE_WITHIN_MS = 4_000;

async function handle(request: Record<string, unknown>): Promise<unknown> {
  const { session, tool } = request;
  const args = isRecord(request.args) ? request.args : {};
  if (typeof session !== 'string' || typeof tool !== 'string') throw new Error('Malformed request');

  if (tool === 'status') {
    const status: Status = { extension: chrome.runtime.getManifest().version, browser: navigator.userAgent, rules: rulesStatus(), profile: await profileName(), rulesFile: usedRulesFile() };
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
      // A page holding unsaved work asks "Leave site?" when its tab is closed, and Chrome waits for
      // the answer. Only the debugger hears that question, so on a tab where it has been used (no
      // page asks before it has been typed into or clicked) it is attached before the tab is closed.
      const waiting = async (): Promise<Closing> => ({ ...(await show(await chrome.tabs.get(tab.id))), asks: true });
      // Asked already, by an earlier try: closing it again would change nothing.
      if (dialogOn(tab.id)?.type === 'beforeunload') return waiting();
      if (wasUsedOn(tab.id)) await send(tab.id, 'Page.enable').catch(() => {});
      // Listening starts before the tab is told to close. (Any other dialog that is open now goes away with the tab.)
      const asks = dialogOn(tab.id) ? new Promise<never>(() => {}) : dialogOpens(tab.id).then(() => 'asks' as const);
      const closing = chrome.tabs.remove(tab.id).then(() => 'closed' as const);
      closing.catch(() => {});
      const outcome = await Promise.race([closing, asks, new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), CLOSE_WITHIN_MS))]);
      if (outcome === 'late') throw new Error('The tab did not close. Chrome may be asking the user whether to leave the page; if so, it closes when they answer.');
      if (outcome === 'asks') return waiting();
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
    case 'page_screenshot':
      return screenshot(await ownPage(session, args.tab));
    case 'page_click': {
      if (args.dialog !== undefined) {
        if (args.dialog !== 'accept' && args.dialog !== 'dismiss') throw new Error('dialog must be accept or dismiss');
        const tab = await ownTab(session, args.tab);
        await permit(tab.url);
        // Dismissing is what gets a stuck page moving again and commits to nothing. Accepting says
        // yes to whatever the page asked ("Delete?", "Leave?"), so it is a write like any other.
        if (args.dialog === 'accept') await permitWrite([tab.url], `Accept the dialog: ${JSON.stringify(dialogOn(tab.id)?.message.slice(0, 200) ?? '')}`);
        // The page asking whether it may be left, most often because its tab is being closed: the
        // tab goes a moment after the yes, not with it.
        const leaving = args.dialog === 'accept' && dialogOn(tab.id)?.type === 'beforeunload';
        const gone = () => chrome.tabs.get(tab.id).then(() => false, () => true);
        try {
          const done = await acted(session, tab.id, () => send(tab.id, 'Page.handleJavaScriptDialog', { accept: args.dialog === 'accept' }).then(() => {}));
          for (let tries = 0; leaving && tries < 40 && !(await gone()); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
          if (!leaving || !(await gone())) return done;
        } catch (error) {
          if (!(await gone())) throw error;
        }
        const closed: Acted = { id: tab.id, title: '', url: '', closed: true };
        return closed;
      }
      const place = await mayWrite(session, args.tab, args.ref, 'Click');
      // A click may load another page. Wherever the tab ends up is judged like any other arrival.
      return acted(session, place.tabId, () => click(place));
    }
    case 'page_upload': {
      if (typeof args.path !== 'string') throw new Error('path must be the absolute path of a file');
      const place = await mayWrite(session, args.tab, args.ref, 'Upload a file with', args.path);
      await upload(place, place.file!);
      return { ...(await arrived(place.tabId)), uploaded: place.file!.path };
    }
    case 'page_type': {
      if (args.select !== undefined) {
        if (typeof args.select !== 'string') throw new Error('select must be the text of an option');
        const place = await mayWrite(session, args.tab, args.ref, `Choose ${JSON.stringify(args.select)} in`);
        const chosen = await one(inFrame(place, place.frameId), (n: number, option: string) => (globalThis as any).__webHands.select(n, option) as { text: string } | { error: string }, [place.ref, args.select]);
        return { ...(await arrived(place.tabId)), chosen: chosen.text };
      }
      if (typeof args.text !== 'string' && typeof args.key !== 'string' && args.clear !== true) throw new Error('Give text, key, clear or select');
      const what = [typeof args.text === 'string' ? `Type ${args.text.length} characters` : '', args.clear === true ? 'clear' : '', typeof args.key === 'string' ? `press ${args.key}` : ''].filter(Boolean).join(', ');
      const place = await mayWrite(session, args.tab, args.ref, `${what} in`);
      // A key, or the Enter between two lines, may make the page do anything.
      if (typeof args.key === 'string' || /[\r\n]/.test(String(args.text ?? ''))) return acted(session, place.tabId, () => type(place, args));
      await type(place, args);
      return arrived(place.tabId);
    }
    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}
