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

/** One line of a page outline, as produced inside a single frame. */
export type FrameLine = {
  depth: number;
  text: string;
  /** Number of an element the agent can act on. Unique within its frame only. */
  ref?: number;
  /** On an iframe line: the token the child frame announced, used only to place the child's lines here. */
  frame?: string;
};

export type Scroll = { y: number; height: number; viewport: number };
export type FrameSnapshot = { token: string; title: string; url: string; scroll: Scroll; lines: FrameLine[] };

/** A whole tab: every frame's lines merged, with refs made unique across frames ("e5", or "f12e5" inside frame 12). */
export type PageLine = { depth: number; text: string; ref?: string };
export type PageSnapshot = { title: string; url: string; scroll: Scroll; lines: PageLine[] };

/** `total` is how much visible text the page has in all, so the reader can tell when the article extraction left a lot out. */
export type PageText = { title: string; url: string; text: string; total: number };

export type TabInfo = { id: number; title: string; url: string };
export type Status = { extension: string; browser: string };

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
