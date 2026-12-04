// Clicking, typing and screenshots, run through the real, bundled extension worker.
// What matters most here is what is NOT sent: no input reaches a page before the gate has passed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { loadExtension } from './fake-chrome.js';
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
  assert.deepEqual(methods(commands), [
    'Input.dispatchMouseEvent:mouseMoved',
    'Input.dispatchMouseEvent:mousePressed',
    'Input.dispatchMouseEvent:mouseReleased',
    'Input.insertText',
    'Input.dispatchKeyEvent:keyDown',
    'Input.dispatchKeyEvent:keyUp',
  ]);
  assert.deepEqual(commands[3]!.params, { text: '안녕하세요' });
  assert.equal(commands[4]!.params.key, 'Enter');

  // Already focused: no click. clear selects what is there so the text replaces it.
  commands.length = 0;
  await result('session-a', 'page_type', { tab: 100, ref: 'e1', text: 'new', clear: true });
  assert.deepEqual(methods(commands), ['Input.dispatchKeyEvent:rawKeyDown', 'Input.dispatchKeyEvent:keyUp', 'Input.insertText']);
  assert.deepEqual(commands[0]!.params.commands, ['selectAll']);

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
  assert.deepEqual(named, ['Emulation.setFocusEmulationEnabled', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent', 'Input.insertText', 'Page.captureScreenshot']);
  assert.doesNotMatch(bundle, /Runtime\.|Network\.|Fetch\.|Storage\.getCookies|Target\./, 'nothing that runs script in a page, or reads its traffic or cookies');

  const { commands, startTool, answer } = await open({});
  const call = startTool('session-a', 'page_click', { tab: 100, ref: 'e1' });
  await answer('once');
  await call;
  assert.equal(commands[0]!.method, 'Emulation.setFocusEmulationEnabled');
});
