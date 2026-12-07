// Connections from this MCP server to the native hosts, over their unix sockets. There is one host
// per Chrome profile that has the extension; most people have one.
import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { hostsDir } from '../shared/paths.js';
import type { Acted, Args, ClientMessage, Reply, TabInfo, Welcome } from '../shared/protocol.js';

export const NOT_CONNECTED =
  'Chrome is not connected. Ask the user to open Chrome and check that the web-hands extension is enabled. ' +
  'Running `npm run doctor` in the web-hands folder shows what is wrong. Do not try to start Chrome yourself.';

// One id per server process, so the extension can tell sessions apart and keep their tabs separate.
const session = randomUUID();

type Host = { path: string; socket: net.Socket; profile: string; named: (() => void)[] };

const hosts = new Map<string, Host>(); // by socket path
const pending = new Map<number, { host: Host; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
/** Which profile each tab is in. Chrome numbers tabs across all its profiles, so a number names one tab. */
const tabs = new Map<number, Host>();
let nextId = 0;

const write = (host: Host, message: ClientMessage) => host.socket.write(JSON.stringify(message) + '\n');

/** Says hello and waits for the host to say which profile it serves. A host that does not answer is not used. */
function greet(host: Host): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000);
    host.named.push(() => (clearTimeout(timer), resolve(true)));
    write(host, { type: 'hello', session });
  });
}

function open(path: string): Promise<Host | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect(path);
    const host: Host = { path, socket, profile: '', named: [] };
    let buf = '';
    socket.unref(); // an idle connection must not keep the server alive after Claude Code closes it
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      // Counted as connected only once it has said which profile it serves.
      void greet(host).then((ok) => (ok ? (hosts.set(path, host), resolve(host)) : (socket.destroy(), resolve(undefined))));
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      for (let end = buf.indexOf('\n'); end >= 0; end = buf.indexOf('\n')) {
        const message = JSON.parse(buf.slice(0, end)) as Reply | Welcome;
        buf = buf.slice(end + 1);
        if (message.type === 'welcome') {
          host.profile = String(message.profile);
          for (const waiting of host.named.splice(0)) waiting();
          continue;
        }
        const call = pending.get(message.id);
        if (!call) continue;
        pending.delete(message.id);
        if (message.ok) call.resolve(message.result);
        else call.reject(new Error(message.error));
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      // A socket file nobody listens on was left by a host that did not get to clean up.
      if (error.code === 'ECONNREFUSED') rmSync(path, { force: true });
    }); // 'close' follows and does the rest
    socket.on('close', () => {
      if (hosts.get(path) === host) hosts.delete(path);
      for (const [tab, owner] of tabs) if (owner === host) tabs.delete(tab);
      for (const [id, call] of pending) {
        if (call.host !== host) continue;
        pending.delete(id);
        call.reject(new Error(NOT_CONNECTED));
      }
      resolve(undefined);
    });
  });
}

/** Every host that is running now, each with the current name of its profile. Calls that arrive together share one look. */
let looking: Promise<Host[]> | undefined;
function connected(): Promise<Host[]> {
  looking ??= look().finally(() => (looking = undefined));
  return looking;
}

async function look(): Promise<Host[]> {
  let found: string[] = [];
  try {
    found = readdirSync(hostsDir).filter((name) => name.endsWith('.sock')).map((name) => join(hostsDir, name));
  } catch {
    // no folder: no host has ever started
  }
  // A profile can be renamed while its host runs, so the hosts already connected are asked again.
  await Promise.all(found.map((path) => (hosts.has(path) ? greet(hosts.get(path)!) : open(path))));
  return [...hosts.values()].sort((a, b) => a.profile.localeCompare(b.profile));
}

function send(host: Host, tool: string, args: Args, timeoutMs: number): Promise<unknown> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome did not answer within ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
    pending.set(id, {
      host,
      resolve: (value) => (clearTimeout(timer), resolve(value)),
      reject: (error) => (clearTimeout(timer), reject(error)),
    });
    write(host, { type: 'call', id, tool, args });
  });
}

const names = (all: Host[]) => all.map((host) => host.profile).join(', ');

/** The host for a new tab: the only one, or the one the caller named. */
function choose(all: Host[], profile: unknown): Host {
  if (all.length === 0) throw new Error(NOT_CONNECTED);
  if (profile === undefined) {
    if (all.length === 1) return all[0]!;
    throw new Error(`More than one Chrome profile is connected: ${names(all)}. Say which one with profile. If the user did not say which profile to use, ask them; do not pick one yourself.`);
  }
  const matches = all.filter((host) => host.profile === profile);
  if (matches.length === 0) throw new Error(`No connected Chrome profile is named ${JSON.stringify(profile)}. Connected: ${names(all)}. The user names a profile on the page the web-hands toolbar icon opens.`);
  if (matches.length > 1) throw new Error(`Two connected Chrome profiles are both named ${JSON.stringify(profile)}, so it is not clear which is meant. Ask the user to rename one on the page the web-hands toolbar icon opens.`);
  return matches[0]!;
}

async function listTabs(all: Host[], timeoutMs: number): Promise<TabInfo[]> {
  const lists = await Promise.all(all.map(async (host) => ({ host, list: (await send(host, 'tabs_list', {}, timeoutMs)) as TabInfo[] })));
  return lists.flatMap(({ host, list }) => {
    for (const tab of list) tabs.set(tab.id, host);
    return all.length > 1 ? list.map((tab) => ({ ...tab, profile: host.profile })) : list;
  });
}

/** The profiles connected now, for `npm run doctor` and for messages. */
export const profiles = async (): Promise<string[]> => (await connected()).map((host) => host.profile);

/** Runs one tool in every connected profile. For `npm run doctor`. */
export async function callEach(tool: string, timeoutMs: number): Promise<{ profile: string; result: unknown }[]> {
  const all = await connected();
  if (all.length === 0) throw new Error(NOT_CONNECTED);
  return Promise.all(all.map(async (host) => ({ profile: host.profile, result: await send(host, tool, {}, timeoutMs) })));
}

/** Runs one tool in the extension and returns its result. Rejects with a message meant for the model. */
// The limit leaves room for the user to answer two questions in Chrome (a rules change, then a new
// site: up to 90 seconds each) and for the page to load.
export async function call(tool: string, args: Args = {}, timeoutMs = 240_000): Promise<unknown> {
  if (tool === 'tabs_list') {
    const all = await connected();
    if (all.length === 0) throw new Error(NOT_CONNECTED);
    return listTabs(all, timeoutMs);
  }
  if (tool === 'tab_open') {
    const all = await connected();
    const host = choose(all, args.profile);
    const { profile: _, ...rest } = args;
    const opened = (await send(host, tool, rest, timeoutMs)) as TabInfo;
    tabs.set(opened.id, host);
    return all.length > 1 ? { ...opened, profile: host.profile } : opened;
  }

  // Everything else names a tab, and goes to the profile that tab is in.
  let host = typeof args.tab === 'number' ? tabs.get(args.tab) : undefined;
  if (!host) {
    const all = await connected();
    if (all.length === 0) throw new Error(NOT_CONNECTED);
    if (all.length === 1) {
      host = all[0]!;
    } else {
      // A tab this server has not seen yet (a page opened it, or the server restarted): look for it.
      await listTabs(all, timeoutMs);
      host = typeof args.tab === 'number' ? tabs.get(args.tab) : undefined;
      if (!host) throw new Error(`Tab ${String(args.tab)} is not one of this session's tabs. Use tabs_list to see them.`);
    }
  }
  const result = await send(host, tool, args, timeoutMs);
  // Tabs a click opened belong to the same profile.
  for (const tab of (result as Partial<Acted> | null)?.opened ?? []) if (typeof tab === 'number') tabs.set(tab, host);
  return result;
}
