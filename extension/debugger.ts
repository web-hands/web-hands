// The only file that talks to chrome.debugger. The debugger can do anything to a page, so what is
// sent through it is a short fixed list: real input events and a screenshot. In particular nothing
// here can run script in a page (no Runtime.*), read its network traffic, or read its cookies.

const ALLOWED = new Set([
  'Emulation.setFocusEmulationEnabled', // background tabs otherwise behave as if nobody is looking
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.captureScreenshot',
]);

/** Chrome shows a "started debugging this browser" bar while attached. Detaching when idle lets it go away. */
const IDLE_MS = 20_000;

const attached = new Map<number, { ready: Promise<void>; timer: ReturnType<typeof setTimeout> }>();

function attach(tabId: number): Promise<void> {
  const idle = () => setTimeout(() => void chrome.debugger.detach({ tabId }).catch(() => {}), IDLE_MS);
  const existing = attached.get(tabId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.timer = idle();
    return existing.ready;
  }
  const ready = chrome.debugger
    .attach({ tabId }, '1.3')
    .then(() => chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }))
    .then(() => {});
  attached.set(tabId, { ready, timer: idle() });
  ready.catch(() => attached.delete(tabId));
  return ready;
}

/** Sends one command from the allowed list to a tab, attaching first if needed. */
export async function send<T = unknown>(tabId: number, method: string, params: object = {}): Promise<T> {
  if (!ALLOWED.has(method)) throw new Error(`web-hands does not send the debugger command ${method}`);
  await attach(tabId);
  return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
}

let userStopped: () => void = () => {};
/** Called when the user presses "Cancel" on Chrome's debugging bar: they want the agent to stop. */
export function onUserStop(stopped: () => void): void {
  userStopped = stopped;
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  const entry = attached.get(source.tabId);
  if (entry) clearTimeout(entry.timer);
  attached.delete(source.tabId);
  if (reason === 'canceled_by_user') userStopped();
});
