// Native messaging host. Chrome starts it when the extension connects and stops it by closing stdin.
// It relays calls from MCP servers (unix socket) to the extension (stdin/stdout) and writes the
// activity log. stdout belongs to Chrome: never print to it.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { basename, isAbsolute, join } from 'node:path';
import { frame, unframer } from '../shared/native.js';
import { configPath, errorLogPath, hostsDir, logDir, rulesPath, rulesPathFor } from '../shared/paths.js';
import { isRecord, MAX_MESSAGE_BYTES, PROFILE_NAME, type Welcome, type ExtRequest, type FileReply, type LogEntry, type LogReply, type Reply, type RulesPush } from '../shared/protocol.js';

type Pending = { socket: net.Socket; id: number; session: string; tool: string; detail: Record<string, unknown>; started: number };

const pending = new Map<number, Pending>();
let nextId = 0;

// The Chrome profile this host serves, as the extension named it. Every profile with the extension
// has a host of its own. Until the name arrives nothing is listening, because the name decides
// which rules file calls are judged by.
let profile: string | undefined;

// Nobody can see this process's stderr, so failures go to a file that `npm run doctor` reads.
function fail(message: string): never {
  try {
    appendFileSync(errorLogPath, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Nothing left to report to.
  }
  process.exit(1);
}
process.on('uncaughtException', (error) => fail(error.stack ?? String(error)));

// ---- config.json ----------------------------------------------------------------------------------
//
// Two settings, about the activity log only. The agent can edit this file, so nothing that decides
// what the agent may do is ever read from it.

type Config = { keepDays: number; logText: boolean; problem?: string };
const DEFAULTS: Config = { keepDays: 30, logText: false };
let config: Config = DEFAULTS;
let configStamp: string | undefined;

function readConfig(): Config {
  let stamp = 'none';
  try {
    const { mtimeMs, size } = statSync(configPath);
    stamp = `${mtimeMs}:${size}`;
  } catch {
    // no file: the defaults
  }
  if (stamp === configStamp) return config;
  configStamp = stamp;
  if (stamp === 'none') return (config = DEFAULTS);
  try {
    const data: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!isRecord(data)) throw new Error('must be an object');
    const { keepDays = DEFAULTS.keepDays, logText = DEFAULTS.logText, ...unknown } = data;
    if (Object.keys(unknown).length > 0) throw new Error(`unknown setting ${JSON.stringify(Object.keys(unknown)[0])}`);
    if (typeof keepDays !== 'number' || !Number.isInteger(keepDays) || keepDays < 1 || keepDays > 3650) throw new Error('"keepDays" must be a whole number from 1 to 3650');
    if (typeof logText !== 'boolean') throw new Error('"logText" must be true or false');
    config = { keepDays, logText };
  } catch (error) {
    // A broken file never widens anything: the defaults are the most careful values.
    config = { ...DEFAULTS, problem: (error as Error).message };
  }
  return config;
}

// ---- The activity log -----------------------------------------------------------------------------

const dayOf = (date: Date) => date.toLocaleDateString('sv'); // YYYY-MM-DD in local time
let prunedOn: string | undefined;

/** Deletes log files older than the configured number of days. Runs when the host starts and when the day changes. */
function prune(today: string): void {
  if (prunedOn === today) return;
  prunedOn = today;
  const oldest = dayOf(new Date(Date.now() - (readConfig().keepDays - 1) * 86_400_000));
  for (const file of readdirSync(logDir)) {
    const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)?.[1];
    if (day !== undefined && day < oldest) rmSync(join(logDir, file), { force: true });
  }
}

function log(entry: Record<string, unknown>): void {
  const now = new Date();
  const day = dayOf(now);
  prune(day);
  appendFileSync(join(logDir, `${day}.jsonl`), JSON.stringify({ ts: now.toISOString(), ...(profile === undefined ? {} : { profile }), ...entry }) + '\n');
}

/** The newest lines of the log, oldest first, for the extension's activity page. Long values are cut short. Only this profile's lines: what was done in one profile is not shown in another. */
function recentLog(id: unknown, limit: unknown): void {
  if (typeof id !== 'string') return;
  const wanted = typeof limit === 'number' && limit > 0 ? Math.min(limit, 500) : 200;
  const entries: LogEntry[] = [];
  const files = readdirSync(logDir).filter((file) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file)).sort().reverse();
  for (const file of files) {
    const lines = readFileSync(join(logDir, file), 'utf8').split('\n').filter(Boolean).reverse();
    for (const line of lines) {
      try {
        const entry: unknown = JSON.parse(line);
        if (!isRecord(entry) || (entry.profile !== undefined && entry.profile !== profile)) continue;
        entries.push(Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, typeof value === 'string' && value.length > 300 ? `${value.slice(0, 300)}…` : value])));
      } catch {
        // a line cut off by a crash: skip it
      }
      if (entries.length >= wanted) break;
    }
    if (entries.length >= wanted) break;
  }
  const { keepDays, logText, problem } = readConfig();
  entries.reverse();
  // Chrome drops the connection to a host that sends it more than 1 MB at once: stay well under, losing the oldest lines first.
  while (entries.length > 1 && Buffer.byteLength(JSON.stringify(entries)) > MAX_MESSAGE_BYTES / 2) entries.splice(0, Math.ceil(entries.length / 4));
  const message: LogReply = { log: { id, entries, keepDays, logText, ...(problem === undefined ? {} : { configProblem: problem }) } };
  process.stdout.write(frame(message));
}

// ---- rules.json ---------------------------------------------------------------------------------
//
// The host is only a courier for the rules file: it hands the text to the extension, which decides
// what is in force, and it writes one line when the extension says the user chose a level.
// Nothing that arrives on the socket can reach these functions.

let sentStamp: string | undefined;

/** The rules file this profile uses: its own (rules.<name>.json) if there is one, otherwise the shared rules.json. */
function rulesFile(): string {
  const own = profile === undefined ? undefined : rulesPathFor(profile);
  return own !== undefined && existsSync(own) ? own : rulesPath;
}

function rulesStamp(file: string): string {
  try {
    const { mtimeMs, size } = statSync(file);
    return `${basename(file)}:${mtimeMs}:${size}`;
  } catch {
    return 'none';
  }
}

/** Sends the rules file to the extension if it changed since the last time. Called at start and before every call. */
function pushRules(): void {
  if (profile === undefined) return;
  const file = rulesFile();
  const stamp = rulesStamp(file);
  if (stamp === sentStamp) return;
  sentStamp = stamp;
  let text: string | null = null;
  if (stamp !== 'none') {
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      text = ''; // unreadable: the extension treats it as an invalid file
    }
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES / 2) text = '';
  }
  const push: RulesPush = { rules: { text, stamp, file: basename(file) } };
  process.stdout.write(frame(push));
}

function saveRule(site: unknown, level: unknown): void {
  const file = rulesFile();
  if (typeof site !== 'string' || !/^(\*\.)?[a-z0-9.\-\[\]:]{1,253}$/.test(site)) return;
  if (level !== 'block' && level !== 'read' && level !== 'write' && level !== 'auto') return;
  let data: Record<string, unknown> = { default: 'ask', sites: {} };
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    // No file yet: start one. A file that is there but broken is the user's to fix; do not overwrite it.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return log({ event: 'rules-not-saved', site, level, error: `${basename(file)} is not valid JSON` });
  }
  if (!isRecord(data)) return log({ event: 'rules-not-saved', site, level, error: `${basename(file)} is not an object` });
  data.sites = { ...(isRecord(data.sites) ? data.sites : {}), [site]: level };
  // Written beside the file and renamed over it, so a reader never sees half a file.
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(draft, file);
  pushRules();
}

/** What the activity log keeps of a call's arguments. Typed text is kept only if the user turned that on in config.json; otherwise only its length. */
function detail(args: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const name of ['url', 'ref', 'key', 'to', 'path', 'dialog']) if (typeof args[name] === 'string') kept[name] = (args[name] as string).slice(0, 2000);
  if (typeof args.text === 'string') kept.chars = args.text.length;
  if (args.select !== undefined) kept.select = true;
  if (readConfig().logText) {
    if (typeof args.text === 'string') kept.text = args.text.slice(0, 2000);
    if (typeof args.select === 'string') kept.select = args.select.slice(0, 200);
  }
  return kept;
}

// The agent names a file to upload. Before the user is asked, the host says what that name really
// points at: with symbolic links followed, so the path shown to the user is the file that would go.
// It only looks; it never opens the file. Chrome reads it if the user says yes.
function describeFile(id: unknown, path: unknown): void {
  if (typeof id !== 'string') return;
  let answer: FileReply['file'];
  try {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('The path must be absolute (start with /).');
    const real = realpathSync(path);
    const stat = statSync(real);
    if (!stat.isFile()) throw new Error('That path is not a file.');
    answer = { id, ok: true, info: { path: real, size: stat.size } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    answer = { id, ok: false, error: code === 'ENOENT' ? 'There is no file at that path.' : code === 'EACCES' ? 'That file cannot be read.' : (error as Error).message };
  }
  const message: FileReply = { file: answer };
  process.stdout.write(frame(message));
}

function reply(socket: net.Socket, message: Reply): void {
  if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
}

function finish(hostId: number, outcome: { ok: true; result: unknown } | { ok: false; error: string }, site?: string): void {
  const call = pending.get(hostId);
  if (!call) return;
  pending.delete(hostId);
  reply(call.socket, { type: 'result', id: call.id, ...outcome });
  log({
    session: call.session,
    tool: call.tool,
    ...(site === undefined ? {} : { site }),
    ...call.detail,
    ok: outcome.ok,
    ...(outcome.ok ? {} : { error: outcome.error }),
    ms: Date.now() - call.started,
  });
}

function onClient(socket: net.Socket): void {
  let session: string | undefined;
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('error', () => {});
  socket.on('close', () => {
    for (const [hostId, call] of pending) if (call.socket === socket) pending.delete(hostId);
  });
  socket.on('data', (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX_MESSAGE_BYTES) return void socket.destroy();
    for (let end = buf.indexOf('\n'); end >= 0; end = buf.indexOf('\n')) {
      const line = buf.slice(0, end);
      buf = buf.slice(end + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return void socket.destroy();
      }
      if (!isRecord(message)) return void socket.destroy();

      if (message.type === 'hello' && typeof message.session === 'string' && /^[\w-]{1,64}$/.test(message.session)) {
        session = message.session;
        // Answered every time, so a server can ask again and learn a new name.
        const welcome: Welcome = { type: 'welcome', profile: profile! };
        socket.write(JSON.stringify(welcome) + '\n');
      } else if (message.type === 'call' && typeof message.id === 'number' && typeof message.tool === 'string' && isRecord(message.args)) {
        if (session === undefined) {
          reply(socket, { type: 'result', id: message.id, ok: false, error: 'hello must come first' });
          continue;
        }
        const hostId = ++nextId;
        pending.set(hostId, { socket, id: message.id, session, tool: message.tool, detail: detail(message.args), started: Date.now() });
        pushRules(); // the extension must judge this call by the rules as they are now
        const request: ExtRequest = { id: hostId, session, tool: message.tool, args: message.args };
        const framed = frame(request);
        if (framed.length > MAX_MESSAGE_BYTES) finish(hostId, { ok: false, error: 'Request is larger than 1 MB' });
        else process.stdout.write(framed);
      } else {
        socket.destroy();
      }
    }
  });
}

function onExtensionMessage(message: unknown): void {
  if (!isRecord(message)) return;
  if (typeof message.profile === 'string') return named(message.profile);
  if (profile === undefined) return; // nothing is acted on for a profile that has not said its name
  if (isRecord(message.save)) return saveRule(message.save.site, message.save.level);
  if (isRecord(message.file)) return describeFile(message.file.id, message.file.path);
  if (isRecord(message.log)) return recentLog(message.log.id, message.log.limit);
  if (isRecord(message.event)) return log({ ...message.event, event: String(message.event.event ?? 'event') });
  if (typeof message.id !== 'number') return;
  const site = typeof message.site === 'string' ? message.site.slice(0, 253) : undefined;
  if (message.ok === true) finish(message.id, { ok: true, result: message.result }, site);
  else finish(message.id, { ok: false, error: typeof message.error === 'string' ? message.error : 'Extension reported an error' }, site);
}

const socketPath = join(hostsDir, `${process.pid}.sock`);
let listening = false;

function shutdown(): never {
  if (listening) rmSync(socketPath, { force: true });
  process.exit(0);
}

/** The extension says which profile it is in: at the start, and again if the user renames it. */
function named(name: string): void {
  // The name becomes part of a file path, so it is checked here and not taken on the extension's word.
  if (!PROFILE_NAME.test(name)) return;
  profile = name;
  sentStamp = undefined; // another name may mean another rules file
  pushRules();
  if (listening) return;
  listening = true;
  rmSync(socketPath, { force: true }); // a file left by an earlier process that had this number
  // The umask already keeps other users out; this drops the leftover execute bit so the mode is exactly 0600.
  net.createServer(onClient).listen(socketPath, () => chmodSync(socketPath, 0o600));
}

process.umask(0o077); // the folder, the sockets and the logs are for this user only
mkdirSync(logDir, { recursive: true });
mkdirSync(hostsDir, { recursive: true });
prune(dayOf(new Date()));
process.stdin.on('data', unframer(onExtensionMessage));
process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
