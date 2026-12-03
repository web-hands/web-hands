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

/** Extension → host: the answer to a request. */
export type ExtReply = { id: number } & ({ ok: true; result: unknown } | { ok: false; error: string });

/**
 * Host → extension, unasked: the current text of rules.json (null when there is no file) and a
 * stamp that changes whenever the file is written. The host only carries the text; the extension
 * decides what it means and what is in force.
 */
export type RulesPush = { rules: { text: string | null; stamp: string } };

/** Extension → host, unasked. Only the extension can send these: the host never accepts them from the socket. */
export type ExtNotice =
  /** Write one site's level into rules.json: the user just chose it in a confirmation window. */
  | { save: { site: string; level: string } }
  /** Something for the activity log that is not a tool call: an answer to a question, a rules change. */
  | { event: Record<string, unknown> };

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
/** `skipped` lists sites whose frames were left out because the rules do not allow reading them. */
export type PageSnapshot = { title: string; url: string; scroll: Scroll; lines: PageLine[]; skipped?: string[] };

/** `total` is how much visible text the page has in all, so the reader can tell when the article extraction left a lot out. */
export type PageText = { title: string; url: string; text: string; total: number; skipped?: string[] };

/** `hidden` is set, and the title left out, when the tab is on a site the rules do not allow reading. */
export type TabInfo = { id: number; title: string; url: string; hidden?: string };
export type Status = { extension: string; browser: string; rules: string };

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
