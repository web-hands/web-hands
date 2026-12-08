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
/** Host → server, in answer to every hello: which Chrome profile this host serves. */
export type Welcome = { type: 'welcome'; profile: string };

/** What a Chrome profile may be called. It becomes part of a file name (rules.<name>.json). */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Host → extension, over native messaging. */
export type ExtRequest = { id: number; session: string; tool: string; args: Args };

/**
 * Extension → host: the answer to a request. `site` is where the tool acted (the site the tab was
 * on), for the activity log only: the host writes it down and does not pass it on to the server.
 */
export type ExtReply = { id: number; site?: string } & ({ ok: true; result: unknown } | { ok: false; error: string });

/**
 * Host → extension, unasked: the current text of rules.json (null when there is no file) and a
 * stamp that changes whenever the file is written. The host only carries the text; the extension
 * decides what it means and what is in force.
 */
/** `file` is the name of the rules file this profile uses, for showing to the user. */
export type RulesPush = { rules: { text: string | null; stamp: string; file?: string } };

/** Extension → host, unasked. Only the extension can send these: the host never accepts them from the socket. */
export type ExtNotice =
  /** The name of the Chrome profile this extension runs in. Sent first, and again when the user renames it. */
  | { profile: string }
  /** Write one site's level into rules.json: the user just chose it in a confirmation window. */
  | { save: { site: string; level: string } }
  /** Something for the activity log that is not a tool call: an answer to a question, a rules change. */
  | { event: Record<string, unknown> }
  /** Look at a file the agent wants to upload. The host answers with a FileReply carrying the same id. */
  | { file: { id: string; path: string } }
  /** Read back the newest lines of the activity log, for the extension's own activity page. Answered with a LogReply. */
  | { log: { id: string; limit: number } };

/** One line of the activity log. Long values are cut short. */
export type LogEntry = Record<string, unknown>;
/** Host → extension: the newest log lines, oldest first, and the settings in use. */
export type LogReply = { log: { id: string; entries: LogEntry[]; keepDays: number; logText: boolean; configProblem?: string } };

/** What the file really is: its path with every symbolic link followed, and its size. */
export type FileInfo = { path: string; size: number };
/** Host → extension: the answer to a `file` notice. */
export type FileReply = { file: { id: string } & ({ ok: true; info: FileInfo } | { ok: false; error: string }) };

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
/** `focus` says where the keyboard focus is in this document: on one of its elements, or inside the child frame that announced a token. */
export type FrameSnapshot = { token: string; title: string; url: string; scroll: Scroll; lines: FrameLine[]; focus?: { ref: number } | { frame: string } };

/** A whole tab: every frame's lines merged, with refs made unique across frames ("e5", or "f12e5" inside frame 12). */
export type PageLine = { depth: number; text: string; ref?: string };
/** `skipped` lists sites whose frames were left out because the rules do not allow reading them. */
export type PageSnapshot = { title: string; url: string; scroll: Scroll; lines: PageLine[]; skipped?: string[] };

/** `total` is how much visible text the page has in all, so the reader can tell when the article extraction left a lot out. */
export type PageText = { title: string; url: string; text: string; total: number; skipped?: string[] };

/** `hidden` is set, and the title left out, when the tab is on a site the rules do not allow reading. */
export type TabInfo = {
  id: number;
  title: string;
  url: string;
  hidden?: string;
  /** Which Chrome profile the tab is in. Filled in by the server, and only when more than one profile is connected. */
  profile?: string;
  /** A dialog (alert, confirm, prompt) is open on the tab and blocks its page. Its text comes from the page. */
  dialog?: { type: string; message: string };
};

/** What a click or a key press reports besides where the tab is now. */
export type Acted = TabInfo & {
  /** Tabs the page opened as a result. They belong to the same session. */
  opened?: number[];
  /** The element asked for a file instead of doing anything: page_upload is the tool for it. */
  wantsFile?: boolean;
  /** For a dropdown: the option that was chosen. */
  chosen?: string;
  /** Answering the dialog let the tab close: it is gone. */
  closed?: boolean;
};
/** What tab_close answers: the tab is gone, or its page asks first whether it may be left (a dialog is open on it). */
export type Closing = { id: number } | (TabInfo & { asks: true });
export type Status = { extension: string; browser: string; rules: string; profile?: string; rulesFile?: string };

export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
