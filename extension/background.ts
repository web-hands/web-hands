// Extension service worker. This is where calls from the agent are checked and carried out.
// Permissions are added to manifest.json only when a feature needs them.
import { HOST_NAME, isRecord, type ExtReply, type Status, type TabInfo } from '../shared/protocol.js';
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
      const info = describe(tab);
      await withOwners((owners) => {
        owners[info.id] = session;
      });
      return info;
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
    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}
