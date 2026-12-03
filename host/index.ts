// Native messaging host. Chrome starts it when the extension connects and stops it by closing stdin.
// It relays calls from MCP servers (unix socket) to the extension (stdin/stdout) and writes the
// activity log. stdout belongs to Chrome: never print to it.
import { appendFileSync, chmodSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { frame, unframer } from '../shared/native.js';
import { errorLogPath, logDir, socketPath } from '../shared/paths.js';
import { isRecord, MAX_MESSAGE_BYTES, type ExtRequest, type Reply } from '../shared/protocol.js';

type Pending = { socket: net.Socket; id: number; session: string; tool: string; url?: string; started: number };

const pending = new Map<number, Pending>();
let nextId = 0;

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

function log(entry: Record<string, unknown>): void {
  const now = new Date();
  const day = now.toLocaleDateString('sv'); // YYYY-MM-DD in local time
  appendFileSync(join(logDir, `${day}.jsonl`), JSON.stringify({ ts: now.toISOString(), ...entry }) + '\n');
}

function reply(socket: net.Socket, message: Reply): void {
  if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n');
}

function finish(hostId: number, outcome: { ok: true; result: unknown } | { ok: false; error: string }): void {
  const call = pending.get(hostId);
  if (!call) return;
  pending.delete(hostId);
  reply(call.socket, { type: 'result', id: call.id, ...outcome });
  log({
    session: call.session,
    tool: call.tool,
    ...(call.url === undefined ? {} : { url: call.url }),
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
      } else if (message.type === 'call' && typeof message.id === 'number' && typeof message.tool === 'string' && isRecord(message.args)) {
        if (session === undefined) {
          reply(socket, { type: 'result', id: message.id, ok: false, error: 'hello must come first' });
          continue;
        }
        const hostId = ++nextId;
        const url = message.args.url;
        pending.set(hostId, {
          socket,
          id: message.id,
          session,
          tool: message.tool,
          ...(typeof url === 'string' ? { url } : {}),
          started: Date.now(),
        });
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
  if (!isRecord(message) || typeof message.id !== 'number') return;
  if (message.ok === true) finish(message.id, { ok: true, result: message.result });
  else finish(message.id, { ok: false, error: typeof message.error === 'string' ? message.error : 'Extension reported an error' });
}

function shutdown(): never {
  rmSync(socketPath, { force: true });
  process.exit(0);
}

process.umask(0o077); // the folder, the socket and the logs are for this user only
mkdirSync(logDir, { recursive: true });

function listen(): void {
  rmSync(socketPath, { force: true }); // a file left over from a crash
  // The umask already keeps other users out; this drops the leftover execute bit so the mode is exactly 0600.
  net.createServer(onClient).listen(socketPath, () => chmodSync(socketPath, 0o600));
  process.stdin.on('data', unframer(onExtensionMessage));
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// If something answers on the socket, a host is already running. Right after the extension reloads
// that is the previous host on its way out, so wait a moment before deciding it is a second profile.
function start(attemptsLeft: number): void {
  const probe = net.connect(socketPath);
  probe.once('error', listen);
  probe.once('connect', () => {
    probe.destroy();
    if (attemptsLeft === 0) fail('Another web-hands host is already running. Only one Chrome profile is supported.');
    setTimeout(() => start(attemptsLeft - 1), 100);
  });
}
start(10);
