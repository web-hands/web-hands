// The only file that talks to chrome.debugger. The debugger can do anything to a page, so what is
// sent through it is a short fixed list: real input events, a screenshot, putting a file the user
// approved into a file field, and answering a dialog. In particular nothing here can run script in
// a page (no Runtime.*), read its network traffic, or read its cookies.

const ALLOWED = new Set([
  'Emulation.setFocusEmulationEnabled', // background tabs otherwise behave as if nobody is looking
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.captureScreenshot',
  'Page.enable', // needed to hear about dialogs and file choosers
  'Page.setInterceptFileChooserDialog', // a click on "attach a file" must not open the system's file window
  'Page.getFrameTree', // to check which frame asked for a file
  'Page.handleJavaScriptDialog',
  'DOM.setFileInputFiles',
]);

/** Chrome shows a "started debugging this browser" bar while attached. Detaching when idle lets it go away. */
const IDLE_MS = 20_000;

const attached = new Map<number, { ready: Promise<void>; timer: ReturnType<typeof setTimeout> }>();
const used = new Set<number>();
/** Whether the debugger has ever been attached to this tab: only then can the agent have typed or clicked there. */
export const wasUsedOn = (tabId: number): boolean => used.has(tabId);

function forget(tabId: number): void {
  const entry = attached.get(tabId);
  if (entry) clearTimeout(entry.timer);
  attached.delete(tabId);
  dialogs.delete(tabId);
  choosers.delete(tabId);
}

function attach(tabId: number): Promise<void> {
  const idle = (): ReturnType<typeof setTimeout> =>
    setTimeout(() => {
      const entry = attached.get(tabId);
      if (!entry) return;
      // A dialog freezes its page, and only the debugger can answer it: stay attached while one is open.
      if (dialogs.has(tabId)) return void (entry.timer = idle());
      // Forgotten here, not when Chrome reports the detach: the next command must attach again
      // whether or not that report ever comes.
      forget(tabId);
      void chrome.debugger.detach({ tabId }).catch(() => {});
    }, IDLE_MS);
  const existing = attached.get(tabId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.timer = idle();
    return existing.ready;
  }
  const command = (method: string, params: object = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
  const ready = chrome.debugger
    .attach({ tabId }, '1.3')
    .then(() => command('Emulation.setFocusEmulationEnabled', { enabled: true }))
    .then(() => command('Page.enable'))
    .then(() => command('Page.setInterceptFileChooserDialog', { enabled: true }))
    .then(() => {});
  attached.set(tabId, { ready, timer: idle() });
  used.add(tabId);
  ready.catch(() => attached.delete(tabId));
  return ready;
}

/** Sends one command from the allowed list to a tab, attaching first if needed. */
export async function send<T = unknown>(tabId: number, method: string, params: object = {}): Promise<T> {
  if (!ALLOWED.has(method)) throw new Error(`web-hands does not send the debugger command ${method}`);
  await attach(tabId);
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  } catch (error) {
    // Detached behind our back (Chrome does this when the tab's process is replaced, for one). Attach again, once.
    if (!/not attached|detached/i.test(String(error))) throw error;
    forget(tabId);
    await attach(tabId);
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  }
}

// ---- What Chrome reports back --------------------------------------------------------------------

export type Dialog = { type: string; message: string };
/** A page asked for a file. `frame` is the debugger's own id for the frame that asked. */
export type Chooser = { frame: string; node: number; multiple: boolean; at: number };

const dialogs = new Map<number, Dialog>();
const choosers = new Map<number, Chooser>();
const waiting = new Set<{ tabId: number; kind: 'dialog' | 'chooser'; resolve(): void }>();

function wake(tabId: number, kind: 'dialog' | 'chooser'): void {
  for (const waiter of waiting) {
    if (waiter.tabId !== tabId || waiter.kind !== kind) continue;
    waiting.delete(waiter);
    waiter.resolve();
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const event = (params ?? {}) as Record<string, unknown>;
  if (method === 'Page.javascriptDialogOpening') {
    dialogs.set(tabId, { type: String(event.type), message: String(event.message ?? '').slice(0, 1000) });
    wake(tabId, 'dialog');
  } else if (method === 'Page.javascriptDialogClosed') {
    dialogs.delete(tabId);
  } else if (method === 'Page.fileChooserOpened' && typeof event.backendNodeId === 'number') {
    choosers.set(tabId, { frame: String(event.frameId), node: event.backendNodeId, multiple: event.mode === 'selectMultiple', at: Date.now() });
    wake(tabId, 'chooser');
  }
});

/** The dialog (alert, confirm, prompt) that is open on a tab and blocking its page, if the debugger saw one open. */
export const dialogOn = (tabId: number): Dialog | undefined => dialogs.get(tabId);

/** Resolves when a dialog opens on the tab. */
export function dialogOpens(tabId: number): Promise<void> {
  if (dialogs.has(tabId)) return Promise.resolve();
  return new Promise((resolve) => waiting.add({ tabId, kind: 'dialog', resolve }));
}

/** The file chooser a page opened at or after `since`, waiting up to `ms` for one. */
export async function chooserSince(tabId: number, since: number, ms: number): Promise<Chooser | undefined> {
  const fresh = () => {
    const chooser = choosers.get(tabId);
    return chooser && chooser.at >= since ? chooser : undefined;
  };
  if (!fresh() && ms > 0) {
    await new Promise<void>((resolve) => {
      const waiter = { tabId, kind: 'chooser' as const, resolve };
      waiting.add(waiter);
      setTimeout(() => (waiting.delete(waiter), resolve()), ms);
    });
  }
  return fresh();
}

let userStopped: () => void = () => {};
let stops = 0;
/** How many times the user has pressed "Cancel". A call that sends more than one thing compares it as it goes, and stops. */
export const stopCount = (): number => stops;
/** Called when the user presses "Cancel" on Chrome's debugging bar: they want the agent to stop. */
export function onUserStop(stopped: () => void): void {
  userStopped = stopped;
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  forget(source.tabId);
  if (reason !== 'canceled_by_user') return;
  stops++;
  userStopped();
});
