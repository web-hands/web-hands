// Which sites the agent may use, and the windows that ask the user. Part of the extension's
// service worker. The rules in force live here, in the extension's own storage: the agent can edit
// rules.json, but a change that gives more permission does nothing until the user approves it in
// a window this file opens.
import { PROFILE_NAME, type ExtNotice, type FileInfo, type RulesPush } from '../shared/protocol.js';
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

// ---- The name of this Chrome profile ---------------------------------------------------------------
//
// A person can have the extension in more than one Chrome profile (personal, work). Each has a
// name, which the agent uses to say where a tab should open and which can select a rules file of
// its own. Chrome's own profile name cannot be read from here, so the user types one; until then
// it is a made-up one. It is kept in the extension's storage, where the agent cannot change it.

let profile: string | undefined;

export async function profileName(): Promise<string> {
  if (profile === undefined) {
    const stored = (await chrome.storage.local.get('profile')).profile;
    if (typeof stored === 'string' && PROFILE_NAME.test(stored)) {
      profile = stored;
    } else {
      profile = `profile-${[...crypto.getRandomValues(new Uint8Array(2))].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      await chrome.storage.local.set({ profile });
    }
  }
  return profile;
}

/** The user renames the profile on the activity page. The host is told, since the name may select another rules file. */
export async function renameProfile(name: unknown): Promise<string | undefined> {
  if (typeof name !== 'string' || !PROFILE_NAME.test(name)) return 'A name is 1 to 32 characters: lowercase letters, digits and "-", starting with a letter or digit.';
  profile = name;
  await chrome.storage.local.set({ profile });
  notify({ profile: name });
  return undefined;
}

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
/** The file the host read the rules from: rules.json, or this profile's own. */
let rulesFile = 'rules.json';
let queue: Promise<void> = Promise.resolve();

/** For `npm run doctor`. */
export function rulesStatus(): string {
  if (!received) return 'not received from the host yet. Run `npm run setup`, then reload the extension in chrome://extensions (in that order: the reload is what starts the new host)';
  return problem === undefined ? 'ok' : `${rulesFile} is not valid and is being ignored: ${problem}`;
}

/** For `npm run doctor`. */
export const usedRulesFile = (): string => rulesFile;

/** Resolves when every rules file received so far has been dealt with, including a pending approval. */
export const rulesSettled = (): Promise<void> => queue;

export function onRulesPush({ text, stamp, file }: RulesPush['rules']): void {
  received = true;
  if (typeof file === 'string') rulesFile = file;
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

// ---- Writing --------------------------------------------------------------------------------------

/** How long "allow for 15 minutes" lasts. */
const WRITE_FOR_MS = 15 * 60_000;

// Kept in session storage: gone when the browser closes, and never readable from a page.
async function until(name: 'writeUntil' | 'uploadUntil'): Promise<Record<string, number>> {
  const stored = (await chrome.storage.session.get(name))[name];
  return typeof stored === 'object' && stored !== null ? (stored as Record<string, number>) : {};
}

// The stop button. "Allow for 15 minutes" is simply forgotten. What the user allowed for good (a
// site at `auto`, a folder that may be uploaded from) stays written down but asks again, each one
// until the user allows it once more or the browser is restarted: `stopped` lists the ones allowed
// again since.
async function standing(key: string): Promise<boolean> {
  const again = (await chrome.storage.session.get('stopped')).stopped;
  return !Array.isArray(again) || again.includes(key);
}

async function allowAgain(key: string): Promise<void> {
  const again = (await chrome.storage.session.get('stopped')).stopped;
  if (Array.isArray(again) && !again.includes(key)) await chrome.storage.session.set({ stopped: [...again, key] });
}

/** The user said stop: every allowance is withdrawn, and the next write or upload on any site asks again. */
export async function withdrawAllowances(why: string): Promise<void> {
  await chrome.storage.session.set({ writeUntil: {}, uploadUntil: {}, stopped: [] });
  notify({ event: { event: 'write-allowances-cleared', why } });
}

const readOnly = (host: string) => new Error(`${host} is read-only under the user's rules: clicking, typing and uploading are not allowed there. Do not look for another way to do it.`);

/**
 * Resolves if the agent may change something on the sites of these URLs (the page's own, and the
 * frame's if the element is inside one), and throws with the reason if not. Every site must be
 * at `write` or `auto`. On a `write` site the user is asked, unless they allowed that site for a
 * while; nothing carries over to another site, and the level is looked up again on every call.
 */
export async function permitWrite(urls: unknown[], action: string): Promise<void> {
  for (const host of await writable(urls)) {
    if (((await until('writeUntil'))[host] ?? 0) > Date.now()) continue;
    const answer = await ask({ kind: 'write', host, action: action.slice(0, 300) });
    notify({ event: { event: 'write-question', site: host, answer: answer ?? 'no answer' } });
    if (answer === 'deny') throw new Error(`The user refused this action on ${host}. Do not try again unless the user asks you to.`);
    if (answer !== 'once' && answer !== 'allow' && answer !== 'always') throw new Error(`The user did not allow this action on ${host}: the question in Chrome was closed or not answered. Do not try again unless the user asks you to.`);
    // The rules may have been lowered while the window was open. The answer was about a site open to writing.
    const rules = await rulesInForce();
    const level = levelFor(rules, host);
    if (level !== 'write' && level !== 'auto') throw readOnly(host);
    if (answer === 'allow') await chrome.storage.session.set({ writeUntil: { ...(await until('writeUntil')), [host]: Date.now() + WRITE_FOR_MS } });
    if (answer === 'always') {
      // "Always" is the `auto` level, for this one site, saved in the rules file like a first-visit answer.
      if (level === 'write') {
        await setInForce({ default: rules.default, sites: { ...rules.sites, [host]: 'auto' } });
        notify({ save: { site: host, level: 'auto' } });
      }
      await allowAgain(`write\n${host}`);
    }
  }
}

/** Checks that every one of these URLs is on a site open to writing. Returns the sites that ask before each action. */
async function writable(urls: unknown[]): Promise<Set<string>> {
  const asking = new Set<string>();
  for (const url of urls) {
    const { host, level } = await levelOf(url);
    if (!received || host === undefined) throw new Error('Blocked: not a page the rules allow.');
    if (level === 'auto' && (await standing(`write\n${host}`))) continue;
    if (level !== 'write' && level !== 'auto') throw readOnly(host);
    asking.add(host);
  }
  return asking;
}

/** The activity page turns a site the agent writes to without asking back into one that asks. */
export async function askBeforeWriting(site: unknown): Promise<void> {
  const rules = await rulesInForce();
  if (typeof site !== 'string' || rules.sites[site] !== 'auto') return;
  await setInForce({ default: rules.default, sites: { ...rules.sites, [site]: 'write' } });
  notify({ save: { site, level: 'write' } });
}

// ---- Uploading -------------------------------------------------------------------------------------

/** A folder the user allowed files to be uploaded from, to one site, without a question each time. */
export type UploadFolder = { site: string; folder: string };
const folderKey = ({ site, folder }: UploadFolder) => `upload\n${site}\n${folder}`;

// Kept in the extension's own storage, per Chrome profile, where the agent cannot write.
async function uploadFolders(): Promise<UploadFolder[]> {
  const stored = (await chrome.storage.local.get('uploadFolders')).uploadFolders;
  return Array.isArray(stored) ? stored.filter((entry): entry is UploadFolder => typeof entry?.site === 'string' && typeof entry?.folder === 'string') : [];
}

/** The activity page takes a folder off the list. */
export async function forgetUploadFolder(site: unknown, folder: unknown): Promise<void> {
  await chrome.storage.local.set({ uploadFolders: (await uploadFolders()).filter((entry) => entry.site !== site || entry.folder !== folder) });
}

/**
 * Resolves if the agent may put this file into a page on these sites. The sites must be open to
 * writing, and then the user is asked, whatever the site's level: a file leaving the computer is
 * not covered by permission to click and type. The window shows the file's real path, which is
 * also what is returned and uploaded. The user can allow the file's folder for that site, for 15
 * minutes or for good; a hidden file or folder is asked about every time regardless.
 */
export async function permitUpload(urls: unknown[], action: string, describe: () => Promise<FileInfo>): Promise<FileInfo> {
  // The sites are checked before the file is looked at: on a site where uploading is not allowed
  // anyway, the agent learns nothing about what is on the disk.
  await writable(urls);
  const file = await describe();
  const host = hostOf(urls.at(-1)) ?? '';
  // A name starting with a dot is how keys, tokens and settings are usually stored.
  const hidden = file.path.split('/').some((part) => part.startsWith('.') && part.length > 1);
  // The folder the real file is in, and only that one: not the folders inside it.
  const from: UploadFolder = { site: host, folder: file.path.slice(0, file.path.lastIndexOf('/')) || '/' };
  const key = folderKey(from);
  if (!hidden) {
    const forNow = ((await until('uploadUntil'))[key] ?? 0) > Date.now();
    const forGood = !forNow && (await uploadFolders()).some((entry) => folderKey(entry) === key) && (await standing(key));
    if (forNow || forGood) {
      notify({ event: { event: 'upload-allowed', site: host, path: file.path, by: forNow ? '15 minutes' : 'always' } });
      return file;
    }
  }
  const answer = await ask({ kind: 'upload', host, action: action.slice(0, 300), path: file.path, size: file.size, hidden, folder: from.folder });
  notify({ event: { event: 'upload-question', site: host, path: file.path, answer: answer ?? 'no answer' } });
  if (answer === 'deny') throw new Error(`The user refused to upload that file to ${host}. Do not try again unless the user asks you to.`);
  if (answer !== 'allow' && answer !== 'folder' && answer !== 'always') throw new Error(`The user did not allow the upload to ${host}: the question in Chrome was closed or not answered. Do not try again unless the user asks you to.`);
  // The rules may have been lowered while the window was open.
  await writable(urls);
  // For a hidden file the answer covers that one file, whichever button it was.
  if (!hidden && answer === 'folder') await chrome.storage.session.set({ uploadUntil: { ...(await until('uploadUntil')), [key]: Date.now() + WRITE_FOR_MS } });
  if (!hidden && answer === 'always') {
    const folders = await uploadFolders();
    if (!folders.some((entry) => folderKey(entry) === key)) await chrome.storage.local.set({ uploadFolders: [...folders, from] });
    await allowAgain(key);
  }
  return file;
}

export type Overview = {
  rules: Rules;
  rulesStatus: string;
  rulesFile: string;
  profile: string;
  /** Sites allowed for 15 minutes, with when that ends. */
  writeUntil: Record<string, number>;
  /** Folders allowed for 15 minutes, with when that ends, and the ones allowed for good. */
  uploadUntil: (UploadFolder & { until: number })[];
  uploadFolders: UploadFolder[];
  /** The user pressed stop: what was allowed for good asks again. */
  stopped: boolean;
};

/** For the activity page: the rules in force, what is allowed without a question right now, and the state of rules.json. */
export async function overview(): Promise<Overview> {
  const now = Date.now();
  const current = Object.fromEntries(Object.entries(await until('writeUntil')).filter(([, ends]) => ends > now));
  const uploads = Object.entries(await until('uploadUntil'))
    .filter(([, ends]) => ends > now)
    .map(([key, ends]) => ({ site: key.split('\n')[1] ?? '', folder: key.split('\n')[2] ?? '', until: ends }));
  const stopped = Array.isArray((await chrome.storage.session.get('stopped')).stopped);
  return { rules: await rulesInForce(), rulesStatus: rulesStatus(), rulesFile, profile: await profileName(), writeUntil: current, uploadUntil: uploads, uploadFolders: await uploadFolders(), stopped };
}

// ---- Confirmation windows ------------------------------------------------------------------------

export type Prompt =
  | { kind: 'site'; host: string; url: string }
  | { kind: 'rules'; changes: Raise[] }
  | { kind: 'write'; host: string; action: string }
  | { kind: 'upload'; host: string; action: string; path: string; size: number; hidden: boolean; folder: string };

const ANSWERS: Record<Prompt['kind'], string[]> = { site: ['block', 'read', 'write'], rules: ['approve', 'reject'], write: ['deny', 'once', 'allow', 'always'], upload: ['deny', 'allow', 'folder', 'always'] };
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
    windowId = (await chrome.windows.create({ url: chrome.runtime.getURL(`confirm.html#${id}`), type: 'popup', width: 480, height: 460, focused: true }))?.id;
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
