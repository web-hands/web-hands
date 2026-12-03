// Which sites the agent may use, and the windows that ask the user. Part of the extension's
// service worker. The rules in force live here, in the extension's own storage: the agent can edit
// rules.json, but a change that gives more permission does nothing until the user approves it in
// a window this file opens.
import type { ExtNotice, RulesPush } from '../shared/protocol.js';
import { atLeast, hostOf, levelFor, meet, NO_RULES, parseRules, raises, sameRules, type Level, type Raise, type Rules } from '../shared/rules.js';

/** How long a question waits for the user before it counts as "no". */
const ANSWER_WITHIN_MS = 90_000;

// The Chrome Web Store can install extensions. No rule can open it to the agent.
const ALWAYS_BLOCKED = new Set(['chromewebstore.google.com', 'chrome.google.com']);

let notify: (notice: ExtNotice) => void = () => {};
/** The worker passes in the way to reach the host, for saving an answer to rules.json and for the activity log. */
export function setNotifier(send: (notice: ExtNotice) => void): void {
  notify = send;
}

// By default a content script can read and write chrome.storage.local, and a content script runs
// inside a web page's process. The rules in force are kept where only the extension itself can reach.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch((error) => console.error('web-hands: could not restrict storage access', error));

// ---- The rules in force --------------------------------------------------------------------------

let inForce: Rules | undefined;

async function rulesInForce(): Promise<Rules> {
  if (!inForce) {
    const stored = (await chrome.storage.local.get('inForce')).inForce;
    const parsed = stored === undefined ? undefined : parseRules(JSON.stringify(stored));
    inForce = parsed?.ok ? parsed.rules : NO_RULES;
  }
  return inForce;
}

async function setInForce(rules: Rules): Promise<void> {
  inForce = rules;
  await chrome.storage.local.set({ inForce: rules });
}

// ---- rules.json arriving from the host -----------------------------------------------------------

let received = false;
let problem: string | undefined;
let queue: Promise<void> = Promise.resolve();

/** For `npm run doctor`. */
export function rulesStatus(): string {
  if (!received) return 'not received from the host yet. Run `npm run setup`, then reload the extension in chrome://extensions (in that order: the reload is what starts the new host)';
  return problem === undefined ? 'ok' : `rules.json is not valid and is being ignored: ${problem}`;
}

/** Resolves when every rules file received so far has been dealt with, including a pending approval. */
export const rulesSettled = (): Promise<void> => queue;

export function onRulesPush({ text, stamp }: RulesPush['rules']): void {
  received = true;
  // No file is the same as an empty one. An invalid file changes nothing: what was in force stays.
  const parsed = text === null ? { ok: true as const, rules: NO_RULES } : parseRules(text);
  if (!parsed.ok) {
    problem = parsed.error;
    notify({ event: { event: 'rules-invalid', error: parsed.error } });
    return;
  }
  problem = undefined;
  // One file at a time, in the order they arrived: an approval window may be open for the one before.
  queue = queue.then(() => apply(parsed.rules, stamp)).catch((error) => console.warn('web-hands: could not apply rules', error));
}

async function apply(file: Rules, stamp: string): Promise<void> {
  // Whatever the file lowers takes effect at once, and what is in force is lowered with it. The
  // comparison below is always against what is in force now, never against something approved
  // earlier: lowering a site and raising it again must ask again.
  const before = await rulesInForce();
  const lowered = meet(before, file);
  const taken = raises(lowered, before);
  if (taken.length > 0) notify({ event: { event: 'rules-lowered', changes: taken.map(({ site, from, to }) => ({ site, from: to, to: from })) } });

  const wanted = raises(lowered, file);
  if (wanted.length === 0) {
    if (taken.length > 0 || !sameRules(before, file)) await setInForce(file);
    return;
  }
  await setInForce(lowered);

  // Asked once per version of the file. Saving the file again (even unchanged) asks again.
  if ((await chrome.storage.local.get('declined')).declined === stamp) return;
  const answer = await ask({ kind: 'rules', changes: wanted });
  if (answer === 'approve') {
    await setInForce(file);
  } else {
    await chrome.storage.local.set({ declined: stamp });
  }
  notify({ event: { event: 'rules-raise', changes: wanted, answer: answer ?? 'no answer' } });
}

// ---- Checking a URL ------------------------------------------------------------------------------

export async function levelOf(url: unknown): Promise<{ host: string | undefined; level: Level }> {
  const host = hostOf(url);
  if (host === undefined || ALWAYS_BLOCKED.has(host)) return { host, level: 'block' };
  return { host, level: levelFor(await rulesInForce(), host) };
}

/** Whether the rules allow reading this URL right now. Never asks the user. */
export async function readable(url: unknown): Promise<boolean> {
  return received && atLeast((await levelOf(url)).level, 'read');
}

const asking = new Map<string, Promise<string | undefined>>();

/**
 * Resolves if the agent may open or read this URL, and throws with the reason if not. A site the
 * user has not decided about is put to them in a window; their answer is kept.
 */
export async function permit(url: unknown): Promise<void> {
  if (!received) throw new Error('web-hands is not ready: the native host did not send the site rules. Ask the user to run `npm run setup` in the web-hands folder and then reload the extension in chrome://extensions.');
  const { host, level } = await levelOf(url);
  if (host === undefined) throw new Error('Blocked: not an http(s) page.');
  if (atLeast(level, 'read')) return;
  if (level === 'block') throw new Error(`Blocked by the user's rules: ${host}. Do not look for another way to reach it.`);

  let question = asking.get(host);
  if (!question) {
    // Calls for the same site while the window is open share the one question and its answer.
    question = ask({ kind: 'site', host, url: String(url).slice(0, 300) })
      .then(async (answer) => {
        notify({ event: { event: 'site-question', site: host, answer: answer ?? 'no answer' } });
        if (answer === 'block' || answer === 'read' || answer === 'write') {
          const rules = await rulesInForce();
          await setInForce({ default: rules.default, sites: { ...rules.sites, [host]: answer } });
          notify({ save: { site: host, level: answer } });
        }
        return answer;
      })
      .finally(() => asking.delete(host));
    asking.set(host, question);
  }
  const answer = await question;
  if (answer === 'read' || answer === 'write') return;
  if (answer === 'block') throw new Error(`The user blocked ${host}. Do not look for another way to reach it.`);
  throw new Error(`The user did not allow ${host}: the question in Chrome was closed or not answered. Do not try again unless the user asks you to.`);
}

// ---- Confirmation windows ------------------------------------------------------------------------

export type Prompt = { kind: 'site'; host: string; url: string } | { kind: 'rules'; changes: Raise[] };

const ANSWERS: Record<Prompt['kind'], string[]> = { site: ['block', 'read', 'write'], rules: ['approve', 'reject'] };
const open = new Map<string, { prompt: Prompt; done(answer: string | undefined): void }>();

/** Opens a window with the question and resolves with the button pressed, or undefined if the window was closed or time ran out. */
async function ask(prompt: Prompt): Promise<string | undefined> {
  const id = crypto.randomUUID();
  let windowId: number | undefined;
  const answered = new Promise<string | undefined>((resolve) => {
    const closed = (removed: number) => removed === windowId && done(undefined);
    const timer = setTimeout(() => done(undefined), ANSWER_WITHIN_MS);
    const done = (answer: string | undefined) => {
      if (!open.delete(id)) return;
      clearTimeout(timer);
      chrome.windows.onRemoved.removeListener(closed);
      if (windowId !== undefined) chrome.windows.remove(windowId).catch(() => {});
      resolve(answer);
    };
    chrome.windows.onRemoved.addListener(closed);
    // Registered before the window exists: its page asks for the question as soon as it loads.
    open.set(id, { prompt, done });
  });
  try {
    windowId = (await chrome.windows.create({ url: chrome.runtime.getURL(`confirm.html#${id}`), type: 'popup', width: 480, height: 420, focused: true }))?.id;
  } catch (error) {
    open.get(id)?.done(undefined); // no window could be shown: the same as no answer
    console.warn('web-hands: could not open a confirmation window', error);
  }
  return answered;
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  // Answers count only when they come from this extension's own confirmation page. Content
  // scripts can send messages here too, and they run inside web pages.
  if (sender.id !== chrome.runtime.id || sender.url?.split('#')[0] !== chrome.runtime.getURL('confirm.html')) return;
  if (typeof message !== 'object' || message === null) return;
  const { id, type, answer } = message as Record<string, unknown>;
  const entry = typeof id === 'string' ? open.get(id) : undefined;
  if (!entry) return;
  if (type === 'load') respond(entry.prompt);
  else if (type === 'answer' && typeof answer === 'string' && ANSWERS[entry.prompt.kind].includes(answer)) entry.done(answer);
});
