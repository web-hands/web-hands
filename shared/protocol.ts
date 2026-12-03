// Message shapes shared by the server, the host and the extension. No runtime imports: this file
// is bundled into the extension as well as run by Node.

export const HOST_NAME = 'com.web_hands.host';

/** Chrome refuses host → extension messages larger than 1 MB. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

export type Args = Record<string, unknown>;

/** Server → host, one JSON object per line on the unix socket. `hello` must come first. */
export type ClientMessage =
  | { type: 'hello'; session: string }
  | { type: 'call'; id: number; tool: string; args: Args };

/** Host → server. */
export type Reply = { type: 'result'; id: number } & ({ ok: true; result: unknown } | { ok: false; error: string });

/** Host → extension, over native messaging. */
export type ExtRequest = { id: number; session: string; tool: string; args: Args };

/** Extension → host. */
export type ExtReply = { id: number } & ({ ok: true; result: unknown } | { ok: false; error: string });

export type TabInfo = { id: number; title: string; url: string };
export type Status = { extension: string; browser: string };

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
