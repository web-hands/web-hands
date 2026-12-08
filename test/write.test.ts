// Clicking, typing and screenshots, run through the real, bundled extension worker.
// What matters most here is what is NOT sent: no input reaches a page before the gate has passed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { EXTENSION_ID, loadExtension } from './fake-chrome.js';
import { built } from './helpers.js';

const methods = (commands: { method: string; params: any }[]) => commands.map((c) => (c.method === 'Input.dispatchMouseEvent' || c.method === 'Input.dispatchKeyEvent' ? `${c.method}:${c.params.type}` : c.method));
const inputs = <T extends { method: string }>(commands: T[]) => commands.filter((c) => c.method.startsWith('Input.'));

/** An extension with one tab open on https://shop.example/, under the given rules. */
async function open(sites: Record<string, string>) {
  const extension = loadExtension();
  extension.withRules({ 'shop.example': 'write', ...sites });
  await extension.result('session-a', 'tab_open', { url: 'https://shop.example/' });
  return extension;
}

test('on a read-only site nothing can be clicked or typed, and nobody is asked', async () => {
  const { commands, debugging, windows, refusal, result } = await open({ 'shop.example': 'read' });
  for (const [tool, args] of [
    ['page_click', { ref: 'e1' }],
    ['page_type', { ref: 'e1', text: 'hello' }],
    ['page_type', { ref: 'e1', key: 'Enter' }],
    ['page_type', { ref: 'e1', select: 'Large' }],
  ] as const) {
    assert.match(await refusal('session-a', tool, { tab: 100, ...args }), /shop\.example is read-only under the user's rules/);
  }
  assert.deepEqual(commands, []);
  assert.equal(debugging.size, 0, 'the debugger was never attached');
  assert.equal(windows.size, 0);

  // Reading stays allowed, a screenshot included.
  assert.deepEqual(await result('session-a', 'page_screenshot', { tab: 100 }), { image: 'RkFLRS1KUEVH', mimeType: 'image/jpeg', url: 'https://shop.example/' });
});

test('on a write site the user is asked before the first action, and their answer is honoured', async () => {
  const { commands, windows, session, startTool, result, refusal, question, answer, closeWindow, pushRules, events } = await open({});

  // Refused: nothing reaches the page.
  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.deepEqual((await question()).prompt, { kind: 'write', host: 'shop.example', action: 'Click: button "in https://shop.example/"' });
  await sleep(20);
  assert.deepEqual(commands, [], 'nothing is sent while the question is open');
  await answer('deny');
  assert.match((await call as { error: string }).error, /The user refused this action on shop\.example/);
  call = startTool('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'secret words' });
  assert.equal((await question()).prompt.action, 'Type 12 characters in: button "in https://shop.example/"', 'the window says how much will be typed, not what');
  await closeWindow();
  assert.match((await call as { error: string }).error, /did not allow this action/);
  assert.deepEqual(commands, []);

  // Once: this call only.
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('once');
  assert.equal((await call).ok, true);
  assert.equal(inputs(commands).length, 3);
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await question();

  // For 15 minutes: no more questions for this site.
  await answer('allow');
  assert.equal((await call).ok, true);
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await result('session-b', 'tab_open', { url: 'https://shop.example/other' });
  await result('session-b', 'page_click', { tab: 101, ref: 'e1' });
  assert.equal(windows.size, 0, 'the allowance is for the site, whichever session uses it');
  const until = (session.writeUntil as Record<string, number>)['shop.example']!;
  assert.ok(until > Date.now() + 14 * 60_000 && until <= Date.now() + 15 * 60_000);

  // It runs out.
  session.writeUntil = { 'shop.example': Date.now() - 1 };
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;

  // It does not outlive the rule it rests on.
  pushRules({ sites: { 'shop.example': 'read' } });
  assert.match(await refusal('session-a', 'page_click', { tab: 100, ref: 'e1' }), /read-only/);
  assert.equal(windows.size, 0);
  assert.deepEqual(events().filter((event) => event.event === 'write-question').map((event) => event.answer), ['deny', 'no answer', 'once', 'allow', 'allow']);
});

test('an allowance is for one site: another site asks for itself, and an auto site asks nothing', async () => {
  const { windows, startTool, result, question, answer } = await open({ 'blog.example': 'write', 'bot.example': 'auto' });
  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;

  await result('session-a', 'tab_navigate', { tab: 100, url: 'https://blog.example/' });
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal((await question()).prompt.host, 'blog.example', 'the tab moved to another site: its allowance did not follow');
  await answer('deny');
  await call;

  await result('session-a', 'tab_navigate', { tab: 100, url: 'https://bot.example/' });
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal(windows.size, 0);
});

test('an element inside a frame needs writing allowed on the frame\'s site and on the page\'s', async () => {
  const { frames, commands, windows, startTool, result, refusal, question, answer } = await open({ 'pay.example': 'read', 'chat.example': 'write' });
  frames.set(100, [
    { frameId: 1, parentFrameId: 0, url: 'https://pay.example/card' },
    { frameId: 2, parentFrameId: 0, url: 'https://chat.example/box' },
    { frameId: 3, parentFrameId: 2, url: 'about:blank' },
  ]);

  // The page allows writing, the frame's site does not.
  assert.match(await refusal('session-a', 'page_click', { tab: 100, ref: 'f1e1' }), /pay\.example is read-only/);
  assert.equal(windows.size, 0);

  // Both allow it, and each is asked about.
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'f3e1' });
  assert.equal((await question()).prompt.host, 'shop.example');
  await answer('allow');
  assert.equal((await question()).prompt.host, 'chat.example', 'a blank frame counts as the frame around it');
  await answer('allow');
  assert.equal((await call).ok, true);

  // The click lands where the element is: its point in the frame, moved by each frame around it.
  assert.deepEqual(inputs(commands).map((c) => [c.params.type, c.params.x, c.params.y]), [
    ['mouseMoved', 210, 420],
    ['mousePressed', 210, 420],
    ['mouseReleased', 210, 420],
  ]);

  // The other way round: the frame's site allows writing but the page's does not.
  await result('session-a', 'tab_open', { url: 'https://pay.example/' });
  frames.set(101, [{ frameId: 5, parentFrameId: 0, url: 'https://chat.example/box' }]);
  assert.match(await refusal('session-a', 'page_click', { tab: 101, ref: 'f5e1' }), /pay\.example is read-only/);
});

test('the button is pressed only once the pointer is really over the element', async () => {
  const { page, commands, startTool, result, refusal, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  commands.length = 0;

  // Bringing the element into view is still scrolling the page: the first measurements are of a place it is leaving.
  page.stillScrolling = 3;
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  const sent = inputs(commands).map((c) => `${c.params.type} ${c.params.x},${c.params.y}`);
  assert.deepEqual(sent.slice(-3), ['mouseMoved 10,20', 'mousePressed 10,20', 'mouseReleased 10,20'], 'pressed at the place the element came to rest');
  assert.deepEqual(sent.slice(0, -3), ['mouseMoved 10,520', 'mouseMoved 10,520', 'mouseMoved 10,520'], 'before that the pointer was only moved, never pressed');

  // It never comes to rest: the button is never pressed.
  commands.length = 0;
  page.stillScrolling = Infinity;
  assert.match(await refusal('session-a', 'page_click', { tab: 100, ref: 'e1' }), /pointer could not be brought over that element/);
  assert.deepEqual(inputs(commands).filter((c) => c.params.type !== 'mouseMoved'), []);
});

test('a click is not sent when something else would receive it', async () => {
  const { page, frames, commands, startTool, refusal, answer } = await open({ 'chat.example': 'write' });
  frames.set(100, [{ frameId: 2, parentFrameId: 0, url: 'https://chat.example/box' }]);
  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'f2e1' });
  await answer('allow');
  await call;
  commands.length = 0;

  page.point = { error: 'Something else is in front of that element (dialog "Subscribe!"). Take a new snapshot.' };
  assert.match(await refusal('session-a', 'page_click', { tab: 100, ref: 'e1' }), /Something else is in front/);
  page.point = { x: 10, y: 20 };
  page.frameCovered = true;
  assert.match(await refusal('session-a', 'page_click', { tab: 100, ref: 'f2e1' }), /frame holding that element is covered/);
  assert.deepEqual(inputs(commands), [], 'no mouse event was sent');
});

test('if the page is replaced while the user is deciding, nothing is sent to the new one', async () => {
  const { reloads, commands, startTool, question, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await question();
  reloads.set(100, '-reloaded'); // same address, different document: the ref no longer means what the user was shown
  await answer('allow');
  assert.match((await call as { error: string }).error, /page changed while waiting/);
  assert.deepEqual(inputs(commands), []);
});

test('a click that loads another page waits for it and reports where the tab ended up', async () => {
  const { page, startTool, result, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;

  // Working out where to click takes longer than the wait for a load to begin: the wait must not start early.
  page.slowMs = 700;
  page.clickLeadsTo = 'https://shop.example/next';
  assert.deepEqual(await result('session-a', 'page_click', { tab: 100, ref: 'e1' }), { id: 100, title: 'Title of https://shop.example/next', url: 'https://shop.example/next' });
});

test('text is typed only where the cursor is known to be', async () => {
  const { page, commands, startTool, result, refusal, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  commands.length = 0;
  page.focused = false;

  // The element is clicked to take the focus, then the text goes in, then the key.
  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: '안녕하세요', key: 'Enter' });
  assert.deepEqual(methods(inputs(commands)), [
    'Input.dispatchMouseEvent:mouseMoved',
    'Input.dispatchMouseEvent:mousePressed',
    'Input.dispatchMouseEvent:mouseReleased',
    'Input.insertText',
    'Input.dispatchKeyEvent:keyDown',
    'Input.dispatchKeyEvent:keyUp',
  ]);
  assert.deepEqual(inputs(commands)[3]!.params, { text: '안녕하세요' });
  assert.equal(inputs(commands)[4]!.params.key, 'Enter');

  // The focus arrives a moment after the click, as it does in a frame from another site: the text waits for it.
  commands.length = 0;
  page.focused = false;
  page.focusAfterMs = 300;
  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'late focus' });
  assert.deepEqual(methods(commands).slice(-1), ['Input.insertText']);
  page.focusAfterMs = 0;

  // Already focused: no click. clear selects what is there so the text replaces it.
  commands.length = 0;
  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'new', clear: true });
  assert.deepEqual(methods(inputs(commands)), ['Input.dispatchKeyEvent:rawKeyDown', 'Input.dispatchKeyEvent:keyUp', 'Input.insertText']);
  assert.deepEqual(inputs(commands)[0]!.params.commands, ['selectAll']);

  // The click does not give the element the focus (something stole it): nothing is typed.
  commands.length = 0;
  page.focused = false;
  page.clickFocuses = false;
  assert.match(await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'password123' }), /Could not put the cursor in that element, so nothing was typed/);
  assert.deepEqual(methods(commands).filter((m) => !m.includes('Mouse')), [], 'no text and no key was sent');

  // Things that are not valid are refused before anything is sent.
  commands.length = 0;
  page.clickFocuses = true;
  for (const args of [{ key: 'F12' }, { key: 'Meta+Q' }, {}, { text: 'x'.repeat(20_001) }, { select: 7 }]) await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', ...args });
  await refusal('session-a', 'page_type', { tab: 100, ref: 'nonsense', text: 'x' });
  assert.deepEqual(commands, []);

  // A dropdown is set without the debugger, through the same gate.
  assert.equal((await result('session-a', 'page_type', { tab: 100, ref: 'e1', select: 'Large' })).chosen, 'Large');
  await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', select: 'no such option' });
  assert.deepEqual(commands, []);
});

test('writing follows the same tab and site rules as reading', async () => {
  const { tabs, redirects, commands, debugging, windows, startTool, result, refusal, answer } = await open({ 'bank.example': 'block' });
  tabs.set(7, { id: 7, url: 'https://shop.example/mine', title: 'Mine', active: true, status: 'complete' }); // the user's own tab
  for (const tool of ['page_click', 'page_type', 'page_screenshot']) {
    await refusal('session-b', tool, { tab: 100, ref: 'e1', text: 'x' }); // another session's tab
    await refusal('session-a', tool, { tab: 7, ref: 'e1', text: 'x' });
  }
  assert.equal(debugging.size, 0);
  assert.equal(windows.size, 0);

  // A click that leads to a blocked site: the tab is reported there with nothing about the page.
  redirects.set('https://shop.example/pay', 'https://bank.example/login');
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  tabs.get(100)!.url = 'https://bank.example/login';
  for (const tool of ['page_click', 'page_type', 'page_screenshot']) assert.match(await refusal('session-a', tool, { tab: 100, ref: 'e1', text: 'x' }), /Blocked by the user's rules: bank\.example/);
  assert.equal(inputs(commands).length, 3, 'only the one allowed click was ever sent');
  assert.deepEqual(await result('session-a', 'tabs_list'), [{ id: 100, title: '', url: 'https://bank.example/login', hidden: "bank.example is blocked by the user's rules" }]);
});

test('"Cancel" on the debugging bar withdraws every allowance', async () => {
  const { session, startTool, result, question, answer, cancelDebugging, events } = await open({});
  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });

  cancelDebugging(100);
  await sleep(20);
  assert.deepEqual(session.writeUntil, {});
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal((await question()).prompt.kind, 'write', 'the next action asks again');
  await answer('deny');
  await call;
  assert.equal(events().at(-2)!.event, 'write-allowances-cleared');
});

test('"Always allow" opens one site to writing without questions, and stop makes it ask again', async () => {
  const { local, windows, session, startTool, result, refusal, question, answer, pushRules, saved, cancelDebugging } = await open({ 'blog.example': 'write' });
  const sites = () => (local.inForce as { sites: Record<string, string> }).sites;

  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('always');
  assert.equal((await call).ok, true);
  assert.equal(sites()['shop.example'], 'auto');
  assert.deepEqual(saved(), [{ site: 'shop.example', level: 'auto' }], 'and the host is told to write it into the rules file');
  assert.equal(session.writeUntil, undefined, 'nothing timed: it does not run out');
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal(windows.size, 0);

  // For that site only.
  await result('session-a', 'tab_open', { url: 'https://blog.example/' });
  call = startTool('session-a', 'page_click', { tab: 101, ref: 'e1' });
  assert.equal((await question()).prompt.host, 'blog.example');

  // The rules are lowered while the window is open: "always" must not put the site back above them.
  pushRules({ sites: { 'shop.example': 'auto', 'blog.example': 'read' } });
  await sleep(20);
  await answer('always');
  assert.match((await call as { error: string }).error, /blog\.example is read-only/);
  assert.equal(sites()['blog.example'], 'read');
  assert.equal(saved().length, 1, 'nothing more was saved');

  // The user presses Cancel on the debugging bar: the site asks again, until they allow it again.
  cancelDebugging(100);
  await sleep(20);
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.deepEqual((await question()).prompt, { kind: 'write', host: 'shop.example', action: 'Click: button "in https://shop.example/"' });
  await answer('once');
  await call;
  call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('always');
  await call;
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal(windows.size, 0);
  assert.equal(saved().length, 1, 'it was at that level already: nothing to save');
  await refusal('session-a', 'page_click', { tab: 101, ref: 'e1' });
});

test('several lines go in with one call, as Enter between them, and never into a one-line field', async () => {
  const { page, commands, result, refusal } = await open({ 'shop.example': 'auto' });
  const typed = () => inputs(commands).filter((c) => c.method === 'Input.insertText' || c.params.type === 'keyDown').map((c) => (c.method === 'Input.insertText' ? c.params.text : c.params.key));
  page.focused = true;

  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: '첫 줄\n\n둘째 줄\r\n셋째 줄' });
  assert.deepEqual(typed(), ['첫 줄', 'Enter', 'Enter', '둘째 줄', 'Enter', '셋째 줄'], 'an empty line is one more Enter');

  // Enter in a one-line field would send the form: refused before a single letter.
  commands.length = 0;
  page.oneLine = true;
  assert.match(await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'search words\nmore' }), /holds one line.*Nothing was typed/);
  assert.deepEqual(typed(), []);
  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'search words', key: 'Enter' });
  assert.deepEqual(typed(), ['search words', 'Enter'], 'one line and the key, asked for by name, still work there');

  // The first Enter moves the cursor elsewhere: the rest is not typed into whatever has it now.
  commands.length = 0;
  page.oneLine = false;
  page.enterBlurs = true;
  assert.match(await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'one\ntwo\nthree' }), /cursor left that element after 2 of 3 lines/);
  assert.deepEqual(typed(), ['one', 'Enter', 'two']);

  // The user presses Cancel on the debugging bar while the lines are going in: the rest stays out.
  commands.length = 0;
  page.enterBlurs = false;
  page.focused = true;
  page.enterCancels = true;
  assert.match(await refusal('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'one\ntwo\nthree' }), /The user stopped this after 1 of 3 lines/);
  assert.deepEqual(typed(), ['one', 'Enter']);
});

test('a screenshot is refused when it would show a frame that may not be read', async () => {
  const { frames, tabs, commands, result, refusal } = await open({ 'shop.example': 'read', 'ok.example': 'read', 'bank.example': 'block' });
  frames.set(100, [{ frameId: 1, parentFrameId: 0, url: 'https://ok.example/widget' }]);
  assert.equal((await result('session-a', 'page_screenshot', { tab: 100 })).url, 'https://shop.example/');
  commands.length = 0;

  for (const url of ['https://bank.example/balance', 'https://undecided.example/ad', 'chrome-extension://ffffffffffffffffffffffffffffffff/panel.html']) {
    frames.set(100, [{ frameId: 1, parentFrameId: 0, url }]);
    assert.match(await refusal('session-a', 'page_screenshot', { tab: 100 }), /would show frames that may not be read/);
  }
  assert.deepEqual(commands, [], 'no picture was taken');

  // The tab moves on while the picture is being taken: the picture is thrown away.
  frames.set(100, []);
  const get = tabs.get.bind(tabs);
  let reads = 0;
  tabs.get = (id: number) => (++reads > 3 ? { ...get(id)!, url: 'https://shop.example/elsewhere' } : get(id));
  assert.match(await refusal('session-a', 'page_screenshot', { tab: 100 }), /page changed while the screenshot was taken/);
});

test('the debugger is only ever sent the commands on the list', async () => {
  const bundle = readFileSync(built('extension/background.js'), 'utf8');
  // Every string in the bundle that looks like a debugger command ("Domain.method").
  const named = [...new Set([...bundle.matchAll(/["'`]([A-Z][A-Za-z]+\.[a-z][A-Za-z]+)["'`]/g)].map((match) => match[1]!))].sort();
  assert.deepEqual(named, [
    'DOM.setFileInputFiles',
    'Emulation.setFocusEmulationEnabled',
    'Input.dispatchKeyEvent',
    'Input.dispatchMouseEvent',
    'Input.insertText',
    'Page.captureScreenshot',
    'Page.enable',
    'Page.fileChooserOpened', // an event the worker listens for, not a command
    'Page.getFrameTree',
    'Page.handleJavaScriptDialog',
    'Page.javascriptDialogClosed', // event
    'Page.javascriptDialogOpening', // event
    'Page.setInterceptFileChooserDialog',
  ]);
  assert.doesNotMatch(bundle, /\bRuntime\.|\bNetwork\.|\bFetch\.|Storage\.getCookies|\bTarget\./, 'nothing that runs script in a page, or reads its traffic or cookies');

  const { commands, startTool, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('once');
  await call;
  assert.deepEqual(commands.slice(0, 3).map((c) => c.method), ['Emulation.setFocusEmulationEnabled', 'Page.enable', 'Page.setInterceptFileChooserDialog']);
});

// ---- Uploads, dialogs, tabs the page opens ---------------------------------------------------------

test('an upload is asked about with the file\'s real path, whatever writing was allowed before', async () => {
  const { page, disk, commands, sent, session, startTool, result, refusal, question, answer, closeWindow, events } = await open({ 'bot.example': 'auto' });
  page.clickAsksForFile = 'top';
  page.kind = 'file input';
  disk.set('/Users/me/link-to-key', { path: '/Users/me/.ssh/id_ed25519', size: 411 });
  session.writeUntil = { 'shop.example': Date.now() + 600_000 }; // "allow for 15 minutes" is in effect
  const sets = () => commands.filter((c) => c.method === 'DOM.setFileInputFiles');

  let call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  assert.deepEqual((await question()).prompt, { kind: 'upload', host: 'shop.example', action: 'Upload a file with: file input "in https://shop.example/"', path: '/Users/me/photo.jpg', size: 204800, hidden: false, folder: '/Users/me' });
  assert.deepEqual(inputs(commands), [], 'nothing is clicked while the question is open');
  await answer('allow');
  assert.equal((await call as { result: { uploaded: string } }).result.uploaded, '/Users/me/photo.jpg');
  assert.deepEqual(sets().map((c) => c.params), [{ files: ['/Users/me/photo.jpg'], backendNodeId: 77 }]);

  // The path the agent gave is a link to something else: the window shows, and Chrome is given, the real file.
  call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/link-to-key' });
  const { prompt } = await question();
  assert.equal(prompt.path, '/Users/me/.ssh/id_ed25519');
  assert.equal(prompt.hidden, true, 'and it is flagged as a hidden file');
  await answer('deny');
  assert.match((await call as { error: string }).error, /The user refused to upload that file/);
  call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  await closeWindow();
  assert.match((await call as { error: string }).error, /did not allow the upload/);
  assert.equal(sets().length, 1, 'no file was set after a refusal');


  // When such a file is allowed, what goes to the page is the real file that was shown, not the name the agent gave.
  disk.set('/Users/me/alias.jpg', { path: '/Volumes/photos/real.jpg', size: 1000 });
  call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/alias.jpg' });
  assert.equal((await question()).prompt.path, '/Volumes/photos/real.jpg');
  await answer('allow');
  await call;
  assert.deepEqual(sets().at(-1)!.params.files, ['/Volumes/photos/real.jpg']);

  // Even on a site where everything else needs no confirmation.
  await result('session-a', 'tab_navigate', { tab: 100, url: 'https://bot.example/' });
  call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  assert.equal((await question()).prompt.host, 'bot.example');
  await answer('allow');
  await call;

  // A file that is not there: the agent is told, and the user is not bothered.
  assert.match(await refusal('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/missing.txt' }), /There is no file at that path/);
  for (const path of [undefined, 7]) await refusal('session-a', 'page_upload', { tab: 100, ref: 'e1', path });
  assert.deepEqual(events().filter((event) => event.event === 'upload-question').map((event) => `${event.path}: ${event.answer}`), [
    '/Users/me/photo.jpg: allow',
    '/Users/me/.ssh/id_ed25519: deny',
    '/Users/me/photo.jpg: no answer',
    '/Volumes/photos/real.jpg: allow',
    '/Users/me/photo.jpg: allow',
  ]);
  assert.equal(sent.filter((message) => message.file).length, 6);
});

test('on a site where uploading is not allowed, the disk is not even looked at', async () => {
  const { sent, windows, commands, frames, refusal, startTool, answer } = await open({ 'shop.example': 'read', 'up.example': 'write', 'pay.example': 'read' });
  assert.match(await refusal('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' }), /read-only/);
  assert.match(await refusal('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/missing.txt' }), /read-only/, 'the answer does not depend on whether the file exists');
  assert.match(await refusal('session-b', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' }), /not one of this session/);
  assert.deepEqual(sent.filter((message) => message.file), []);
  assert.equal(windows.size, 0);
  assert.deepEqual(commands, []);

  // The file field asks from a different frame than the one the user approved: nothing is uploaded.
  const extension = await open({});
  extension.page.kind = 'file input';
  extension.frames.set(100, [{ frameId: 4, parentFrameId: 0, url: 'https://shop.example/widget' }]);
  extension.page.clickAsksForFile = 'cdp-4';
  let call = extension.startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  await extension.answer('allow');
  assert.match((await call as { error: string }).error, /different frame asked for the file/);
  // The element does not ask for a file at all.
  extension.page.clickAsksForFile = undefined;
  call = extension.startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  await extension.answer('allow');
  assert.match((await call as { error: string }).error, /did not ask for a file/);
  assert.deepEqual(extension.commands.filter((c) => c.method === 'DOM.setFileInputFiles'), []);
  void frames; void startTool; void answer;
});

test('uploading through a button is a click on that button first, and needs the permission a click needs', async () => {
  const { page, commands, session, startTool, question, answer } = await open({});
  page.clickAsksForFile = 'top';

  // No allowance: the user is asked about the click, then about the file.
  let call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  assert.deepEqual((await question()).prompt, { kind: 'write', host: 'shop.example', action: 'Click (to choose a file): button "in https://shop.example/"' });
  await answer('deny');
  assert.match((await call as { error: string }).error, /The user refused this action/);
  assert.deepEqual(commands, [], 'the button was not clicked, and the user was not asked about the file');

  // With the site allowed for a while, only the file is asked about.
  session.writeUntil = { 'shop.example': Date.now() + 600_000 };
  call = startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/photo.jpg' });
  assert.equal((await question()).prompt.kind, 'upload');
  await answer('allow');
  assert.equal((await call).ok, true);
});

test('a folder can be allowed for one site: other folders, other sites and hidden files still ask', async () => {
  const local: Record<string, unknown> = {};
  const extension = loadExtension(local);
  extension.withRules({ 'shop.example': 'auto', 'blog.example': 'auto' });
  await extension.result('session-a', 'tab_open', { url: 'https://shop.example/' });
  await extension.result('session-a', 'tab_open', { url: 'https://blog.example/' });
  const { page, disk, commands, session, startTool, result, question, answer, events, cancelDebugging, onMessage } = extension;
  page.clickAsksForFile = 'top';
  page.kind = 'file input';
  for (const path of ['/Users/me/cards/1.png', '/Users/me/cards/2.png', '/Users/me/cards/.env', '/Users/me/cards/old/3.png', '/Users/me/taxes.pdf']) disk.set(path, { path, size: 1000 });
  disk.set('/Users/me/cards/link.png', { path: '/Users/me/.ssh/id_ed25519', size: 411 });
  const upload = (tab: number, path: string) => startTool('session-a', 'page_upload', { tab, ref: 'e1', path });
  const sets = () => commands.filter((c) => c.method === 'DOM.setFileInputFiles').map((c) => c.params.files[0]);
  /** Uploads and says whether the user was asked; if so, answers. */
  const asked = async (tab: number, path: string, choice = 'allow') => {
    const call = upload(tab, path);
    const windowOpened = await Promise.race([question().then(() => true), call.then(() => false)]);
    if (windowOpened) await answer(choice);
    assert.equal((await call).ok, true);
    return windowOpened;
  };

  // For 15 minutes.
  let call = upload(100, '/Users/me/cards/1.png');
  assert.deepEqual((await question()).prompt, { kind: 'upload', host: 'shop.example', action: 'Upload a file with: file input "in https://shop.example/"', path: '/Users/me/cards/1.png', size: 1000, hidden: false, folder: '/Users/me/cards' });
  await answer('folder');
  await call;
  assert.equal(await asked(100, '/Users/me/cards/2.png'), false, 'the next file from that folder goes without a question');
  assert.deepEqual(events().at(-1), { event: 'upload-allowed', site: 'shop.example', path: '/Users/me/cards/2.png', by: '15 minutes' });
  assert.equal(await asked(100, '/Users/me/taxes.pdf'), true, 'a file from another folder asks');
  assert.equal(await asked(100, '/Users/me/cards/old/3.png'), true, 'so does a folder inside the allowed one');
  assert.equal(await asked(101, '/Users/me/cards/2.png'), true, 'and the same folder for another site');
  assert.equal(await asked(100, '/Users/me/cards/.env', 'always'), true, 'a hidden file asks');
  assert.equal(await asked(100, '/Users/me/cards/.env'), true, 'every time, whichever button was pressed');
  assert.equal(await asked(100, '/Users/me/cards/link.png'), true, 'a name in the folder that leads to a file elsewhere is judged by where the file really is');
  assert.equal(local.uploadFolders, undefined, 'nothing was allowed for good');
  session.uploadUntil = Object.fromEntries(Object.keys(session.uploadUntil as object).map((key) => [key, Date.now() - 1]));
  assert.equal(await asked(100, '/Users/me/cards/2.png', 'always'), true, 'the 15 minutes run out');

  // For good: kept in the extension's own storage, across a restart of the worker.
  assert.deepEqual(local.uploadFolders, [{ site: 'shop.example', folder: '/Users/me/cards' }]);
  assert.equal(await asked(100, '/Users/me/cards/1.png'), false);
  assert.deepEqual(events().at(-1), { event: 'upload-allowed', site: 'shop.example', path: '/Users/me/cards/1.png', by: 'always' });
  assert.equal(await asked(101, '/Users/me/cards/1.png'), true, 'still for that one site');
  assert.equal(await asked(100, '/Users/me/taxes.pdf'), true, 'and that one folder');
  assert.equal(await asked(100, '/Users/me/cards/.env'), true);

  // Stop: it asks again until the user allows it again.
  cancelDebugging(100);
  await sleep(20);
  assert.equal(await asked(100, '/Users/me/cards/1.png', 'allow'), true);
  assert.equal(await asked(100, '/Users/me/cards/1.png', 'always'), true, '"this file only" did not bring the folder back');
  assert.equal(await asked(100, '/Users/me/cards/2.png'), false);
  assert.equal((local.uploadFolders as unknown[]).length, 1, 'listed once');

  // The activity page takes the folder off the list, and nothing else can.
  const panel = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/panel.html` };
  onMessage.fire({ panel: 'forget-folder', site: 'shop.example', folder: '/Users/me/cards' }, { id: EXTENSION_ID, url: 'https://shop.example/' }, () => {});
  await sleep(20);
  assert.equal((local.uploadFolders as unknown[]).length, 1);
  onMessage.fire({ panel: 'forget-folder', site: 'shop.example', folder: '/Users/me/cards' }, panel, () => {});
  await sleep(20);
  assert.deepEqual(local.uploadFolders, []);
  assert.equal(await asked(100, '/Users/me/cards/2.png'), true);
  assert.equal(sets().length, 17, 'every upload that was allowed set exactly one file');

  // Another Chrome profile has its own storage: nothing carries over.
  local.uploadFolders = [{ site: 'shop.example', folder: '/Users/me/cards' }];
  const other = loadExtension();
  other.withRules({ 'shop.example': 'auto' });
  await other.result('session-a', 'tab_open', { url: 'https://shop.example/' });
  other.page.clickAsksForFile = 'top';
  other.page.kind = 'file input';
  other.disk.set('/Users/me/cards/1.png', { path: '/Users/me/cards/1.png', size: 1000 });
  call = other.startTool('session-a', 'page_upload', { tab: 100, ref: 'e1', path: '/Users/me/cards/1.png' });
  assert.equal((await other.question()).prompt.kind, 'upload');

  // The rules are lowered while the window is open: the answer no longer counts.
  other.pushRules({ sites: { 'shop.example': 'read' } });
  await sleep(20);
  await other.answer('always');
  assert.match((await call as { error: string }).error, /shop\.example is read-only/);
  assert.equal(other.local.uploadFolders, undefined);
  assert.equal(other.commands.filter((c) => c.method === 'DOM.setFileInputFiles').length, 0);
  void result;
});

test('a tab whose page asks before it is left stays open, and says so at once', async () => {
  const { page, tabs, commands, startTool, result, refusal, question, answer } = await open({});
  let call = startTool('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'a draft' });
  await answer('once');
  await call;

  // The page asks "Leave site?". The call comes back with the question instead of waiting for it.
  page.closeAsks = true;
  const asks = await result('session-a', 'tab_close', { tab: 100 });
  assert.deepEqual(asks, { id: 100, title: 'Title of https://shop.example/', url: 'https://shop.example/', dialog: { type: 'beforeunload', message: '' }, asks: true });
  assert.ok(tabs.has(100));
  assert.equal((await result('session-a', 'tab_close', { tab: 100 })).asks, true, 'asking again changes nothing');

  // Staying is free. Leaving throws the draft away, so it is a write.
  assert.equal((await result('session-a', 'page_click', { tab: 100, dialog: 'dismiss' })).dialog, undefined);
  assert.ok(tabs.has(100));
  assert.equal((await result('session-a', 'tabs_list')).length, 1, 'the tab is still the session\'s');
  await result('session-a', 'tab_close', { tab: 100 });
  call = startTool('session-a', 'page_click', { tab: 100, dialog: 'accept' });
  assert.equal((await question()).prompt.action, 'Accept the dialog: ""');
  await answer('deny');
  await call;
  assert.ok(tabs.has(100));
  call = startTool('session-a', 'page_click', { tab: 100, dialog: 'accept' });
  await answer('once');
  assert.deepEqual((await call as { result: unknown }).result, { id: 100, title: '', url: '', closed: true });
  assert.equal(tabs.has(100), false);
  assert.deepEqual(commands.filter((c) => c.method === 'Page.handleJavaScriptDialog').map((c) => c.params), [{ accept: false }, { accept: true }]);

  // A tab the agent never typed into or clicked in: the debugger is not attached just to close it.
  // If Chrome asks the user there all the same, the call says so instead of waiting for minutes.
  await result('session-a', 'tab_open', { url: 'https://shop.example/other' });
  const attachedBefore = commands.length;
  assert.match(await refusal('session-a', 'tab_close', { tab: 101 }), /did not close. Chrome may be asking the user/);
  assert.equal(commands.length, attachedBefore);
  page.closeAsks = false;
  assert.deepEqual(await result('session-a', 'tab_close', { tab: 101 }), { id: 101 });
});

test('the debugger lets go when idle and takes hold again when needed', async () => {
  const { page, commands, debugging, attaches, startTool, result, refusal, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  assert.deepEqual(attaches, [100]);

  await sleep(1800); // "20 seconds" without a command
  assert.equal(debugging.size, 0, 'detached, so Chrome can take its debugging bar away');
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.deepEqual(attaches, [100, 100], 'the next action attaches again');
  assert.deepEqual(commands.slice(-6, -3).map((c) => c.method), ['Emulation.setFocusEmulationEnabled', 'Page.enable', 'Page.setInterceptFileChooserDialog'], 'and sets the tab up again');

  // While a dialog is open it must not let go: only the debugger can answer the dialog.
  page.clickOpensDialog = { type: 'confirm', message: 'Sure?' };
  await result('session-a', 'page_click', { tab: 100, ref: 'e1' });
  page.clickOpensDialog = undefined;
  await sleep(2000);
  assert.equal(debugging.size, 1, 'still attached');
  assert.match(await refusal('session-a', 'page_snapshot', { tab: 100 }), /A dialog is open on this page/, 'and still knows about the dialog');
  await result('session-a', 'page_click', { tab: 100, dialog: 'dismiss' });
  await sleep(2600);
  assert.equal(debugging.size, 0, 'once it is answered, the debugger lets go as usual');
});

test('a click that asks for a file, or opens a tab, says so', async () => {
  const { page, commands, tabs, startTool, result, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;

  page.clickAsksForFile = 'top';
  assert.equal((await result('session-a', 'page_click', { tab: 100, ref: 'e1' })).wantsFile, true);
  assert.deepEqual(commands.filter((c) => c.method === 'DOM.setFileInputFiles'), [], 'a plain click never chooses a file');

  // The page opens a tab: it joins the session that clicked, in its tab group, under the same rules.
  page.clickAsksForFile = undefined;
  page.clickOpensTab = 300;
  assert.deepEqual((await result('session-a', 'page_click', { tab: 100, ref: 'e1' })).opened, [300]);
  assert.deepEqual((await result('session-a', 'tabs_list')).map((tab: { id: number }) => tab.id), [100, 300]);
  assert.deepEqual(await result('session-b', 'tabs_list'), []);
  assert.equal(tabs.get(300)!.groupId, tabs.get(100)!.groupId);
});

test('a tab the user opens, or one opened from a tab that is not the agent\'s, is not taken over', async () => {
  const { tabs, onTabCreated, result } = await open({});
  tabs.set(50, { id: 50, url: 'https://shop.example/user', title: 'User', active: true, status: 'complete' });
  tabs.set(51, { id: 51, url: 'https://shop.example/from-user', title: 'From user', active: true, status: 'complete' });
  onTabCreated.fire({ sourceTabId: 50, tabId: 51 }); // opened from the user's own tab
  await sleep(20);
  assert.deepEqual((await result('session-a', 'tabs_list')).map((tab: { id: number }) => tab.id), [100]);
});

test('a dialog blocks the page until it is answered; accepting it is a write, dismissing it is not', async () => {
  const { page, commands, windows, session, pushRules, startTool, result, refusal, question, answer } = await open({});
  let call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;

  // The click opens "Delete everything?". The click never comes back, but the call does, with the dialog.
  page.clickOpensDialog = { type: 'confirm', message: 'Delete everything?' };
  const dialog = { type: 'confirm', message: 'Delete everything?' };
  assert.deepEqual((await result('session-a', 'page_click', { tab: 100, ref: 'e1' })).dialog, dialog);
  assert.deepEqual((await result('session-a', 'tabs_list'))[0].dialog, dialog);
  page.clickOpensDialog = undefined;
  for (const [tool, args] of [['page_snapshot', {}], ['page_text', {}], ['page_type', { ref: 'e1', text: 'x' }], ['page_click', { ref: 'e1' }], ['page_screenshot', {}]] as const) {
    assert.match(await refusal('session-a', tool, { tab: 100, ...args }), /A dialog is open on this page and blocks it/);
  }
  await refusal('session-a', 'page_click', { tab: 100, dialog: 'maybe' });
  await refusal('session-b', 'page_click', { tab: 100, dialog: 'dismiss' });

  // Accepting needs the user's say like any write: here the 15 minutes have run out.
  session.writeUntil = {};
  call = startTool('session-a', 'page_click', { tab: 100, dialog: 'accept' });
  assert.deepEqual((await question()).prompt, { kind: 'write', host: 'shop.example', action: 'Accept the dialog: "Delete everything?"' });
  await answer('deny');
  await call;
  assert.deepEqual(commands.filter((c) => c.method === 'Page.handleJavaScriptDialog'), []);

  // Dismissing asks nobody, and works even where writing is not allowed.
  pushRules({ sites: { 'shop.example': 'read' } });
  assert.match(await refusal('session-a', 'page_click', { tab: 100, dialog: 'accept' }), /read-only/);
  assert.equal((await result('session-a', 'page_click', { tab: 100, dialog: 'dismiss' })).dialog, undefined);
  assert.deepEqual(commands.filter((c) => c.method === 'Page.handleJavaScriptDialog').map((c) => c.params), [{ accept: false }]);
  assert.equal(windows.size, 0);
  assert.equal((await result('session-a', 'page_snapshot', { tab: 100 })).url, 'https://shop.example/', 'the page can be read again');
});

test('what a dialog says is not passed on from a site that may not be read', async () => {
  const { page, tabs, startTool, result, answer } = await open({ 'bank.example': 'block' });
  page.clickOpensDialog = { type: 'alert', message: 'Your balance is 1,000,000' };
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('allow');
  await call;
  tabs.get(100)!.url = 'https://bank.example/account';
  assert.deepEqual(await result('session-a', 'tabs_list'), [{ id: 100, title: '', url: 'https://bank.example/account', hidden: "bank.example is blocked by the user's rules" }]);
});
