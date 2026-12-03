// Connection from this MCP server to the native host, over the host's unix socket.
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { socketPath } from '../shared/paths.js';
import type { Args, ClientMessage, Reply } from '../shared/protocol.js';

export const NOT_CONNECTED =
  'Chrome is not connected. Ask the user to open Chrome and check that the web-hands extension is enabled. ' +
  'Running `npm run doctor` in the web-hands folder shows what is wrong. Do not try to start Chrome yourself.';

// One id per server process, so the extension can tell sessions apart and keep their tabs separate.
const session = randomUUID();

const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let nextId = 0;
let connecting: Promise<net.Socket> | undefined;

function send(socket: net.Socket, message: ClientMessage): void {
  socket.write(JSON.stringify(message) + '\n');
}

function connect(): Promise<net.Socket> {
  connecting ??= new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect(socketPath);
    let buf = '';
    socket.unref(); // an idle connection must not keep the server alive after Claude Code closes it
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      send(socket, { type: 'hello', session });
      resolve(socket);
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      for (let end = buf.indexOf('\n'); end >= 0; end = buf.indexOf('\n')) {
        const message = JSON.parse(buf.slice(0, end)) as Reply;
        buf = buf.slice(end + 1);
        const call = pending.get(message.id);
        if (!call) continue;
        pending.delete(message.id);
        if (message.ok) call.resolve(message.result);
        else call.reject(new Error(message.error));
      }
    });
    socket.on('error', () => {}); // 'close' follows and does the cleanup
    socket.on('close', () => {
      connecting = undefined;
      reject(new Error(NOT_CONNECTED));
      for (const call of pending.values()) call.reject(new Error(NOT_CONNECTED));
      pending.clear();
    });
  });
  return connecting;
}

/** Runs one tool in the extension and returns its result. Rejects with a message meant for the model. */
// The limit leaves room for the user to answer two questions in Chrome (a rules change, then a new
// site: up to 90 seconds each) and for the page to load.
export async function call(tool: string, args: Args = {}, timeoutMs = 240_000): Promise<unknown> {
  const socket = await connect();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome did not answer within ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => (clearTimeout(timer), resolve(value)),
      reject: (error) => (clearTimeout(timer), reject(error)),
    });
    send(socket, { type: 'call', id, tool, args });
  });
}
