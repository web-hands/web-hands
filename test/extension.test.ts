// Runs the real, bundled extension worker against a stand-in for Chrome's extension API.
// The extension is the last point before a page is touched, so its checks are tested here directly.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { EXTENSION_ID, loadExtension } from './fake-chrome.js';
import { until } from './helpers.js';

const OPEN = { 'a.example': 'read', 'b.example': 'read', 'c.example': 'read' };

test('the extension connects to the host when it starts, and again after the connection drops', () => {
  const { chrome, port, connections, accessLevel } = loadExtension();
  assert.deepEqual(connections, ['com.web_hands.host']);
  assert.equal(accessLevel(), 'TRUSTED_CONTEXTS', 'the rules in force are stored where content scripts cannot reach');

  chrome.alarms.onAlarm.fire();
  assert.equal(connections.length, 1, 'no second connection while one is open');

  chrome.runtime.lastError = { message: 'Native host has exited.' };
  port.onDisconnect.fire();
  chrome.alarms.onAlarm.fire();
  assert.equal(connections.length, 2);
});

test('nothing is allowed until the host has sent the rules', async () => {
  const { tabs, windows, refusal, result } = loadExtension({ inForce: { default: 'read', sites: {} } });
  for (const [tool, args] of [['tab_open', { url: 'https://a.example/' }], ['page_snapshot', { tab: 100 }]] as const) {
    assert.match(await refusal('session-a', tool, args), /not ready|not one of this session/);
  }
  assert.equal(tabs.size, 0);
  assert.equal(windows.size, 0);
  assert.match((await result('session-a', 'status')).rules, /not received from the host/);
});

test('tab_open opens http(s) pages in the background and nothing else', async () => {
  const { tabs, withRules, result, refusal } = loadExtension();
  withRules(OPEN);

  assert.deepEqual(await result('session-a', 'tab_open', { url: 'https://a.example/' }), { id: 100, title: 'Title of https://a.example/', url: 'https://a.example/' });
  assert.deepEqual({ ...tabs.get(100) }, { id: 100, url: 'https://a.example/', title: 'Title of https://a.example/', active: false, status: 'complete', groupId: 501 });

  await result('session-a', 'tab_open', { url: 'https://a.example/2' });
  await result('session-b', 'tab_open', { url: 'https://a.example/3' });
  assert.equal(tabs.get(101)!.groupId, 501, "a session's tabs share one tab group");
  assert.notEqual(tabs.get(102)!.groupId, 501, 'another session gets its own group');

  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,hi', 'a.example', undefined]) {
    await refusal('session-a', 'tab_open', { url });
  }
  assert.equal(tabs.size, 3, 'a refused URL must not open a tab');
});

test('each session lists only the tabs it opened, and closed tabs drop out', async () => {
  const { chrome, tabs, withRules, result } = loadExtension();
  withRules(OPEN);
  await result('session-a', 'tab_open', { url: 'https://a.example/' });
  await result('session-a', 'tab_open', { url: 'https://a.example/2' });
  await result('session-b', 'tab_open', { url: 'https://b.example/' });

  const list = async (session: string) => (await result(session, 'tabs_list')).map((tab: { url: string }) => tab.url);
  assert.deepEqual(await list('session-a'), ['https://a.example/', 'https://a.example/2']);
  assert.deepEqual(await list('session-b'), ['https://b.example/']);
  assert.deepEqual(await list('session-c'), []);

  tabs.delete(100); // the user closes a tab and Chrome tells the extension
  chrome.tabs.onRemoved.fire(100);
  tabs.delete(102); // a tab closed while the worker was asleep: no event arrives
  assert.deepEqual(await list('session-a'), ['https://a.example/2']);
  assert.deepEqual(await list('session-b'), []);
});

test('an unknown tool is refused', async () => {
  const { withRules, refusal } = loadExtension();
  withRules(OPEN);
  assert.equal(await refusal('session-a', 'run_javascript', { code: 'alert(1)' }), 'Unknown tool: run_javascript');
  assert.equal(await refusal('session-a', 'save', { site: 'evil.example', level: 'write' }), 'Unknown tool: save', 'no call can change the rules');
});

test('a session cannot read, move or close a tab it did not open', async () => {
  const { tabs, injections, navigations, withRules, result, refusal } = loadExtension();
  withRules({ ...OPEN, 'mail.example': 'read', 'evil.example': 'read' });
  await result('session-a', 'tab_open', { url: 'https://a.example/' });
  // Tab 7 stands for a tab the user opened themselves: Chrome knows it, web-hands does not.
  tabs.set(7, { id: 7, url: 'https://mail.example/inbox', title: 'Inbox', active: true, status: 'complete' });

  for (const tab of [100, 7, 999, '100', 100.5, undefined]) {
    for (const [tool, args] of [
      ['page_snapshot', {}],
      ['page_text', {}],
      ['page_scroll', { to: 'down' }],
      ['tab_navigate', { url: 'https://evil.example/' }],
      ['tab_navigate', { to: 'back' }],
      ['tab_navigate', { ref: 'e1' }],
      ['tab_close', {}],
    ] as const) {
      await refusal('session-b', tool, { tab, ...args });
    }
  }
  assert.deepEqual(injections, [], 'no script was injected anywhere');
  assert.deepEqual(navigations, [], 'no tab was navigated');
  assert.deepEqual([...tabs.keys()], [100, 7], 'no tab was closed');
});

test('page tools read only http(s) pages, pinned to the documents checked, in the isolated world', async () => {
  const { tabs, frames, injections, withRules, result, refusal } = loadExtension();
  withRules(OPEN);
  await result('session-a', 'tab_open', { url: 'https://a.example/' });
  frames.set(100, [{ frameId: 8, parentFrameId: 0, url: 'https://b.example/widget' }]);

  assert.deepEqual(await result('session-a', 'page_snapshot', { tab: 100 }), {
    title: 'Fake page',
    url: 'https://a.example/',
    scroll: { y: 0, height: 100, viewport: 100 },
    lines: [
      { depth: 0, text: 'button "in https://a.example/"', ref: 'e1' },
      { depth: 0, text: 'frame (position on the page unknown) https://b.example/widget' },
      { depth: 1, text: 'button "in https://b.example/widget"', ref: 'f8e1' },
    ],
  });
  assert.equal((await result('session-a', 'page_text', { tab: 100 })).text, 'text of https://a.example/');
  await result('session-a', 'page_scroll', { tab: 100, ref: 'f8e3' });
  await refusal('session-a', 'page_scroll', { tab: 100, ref: 'e3); alert(1' });
  await refusal('session-a', 'page_scroll', { tab: 100, ref: 'f9e1' });

  // A snapshot is three steps, the text two, and a scroll starts with the script and one call (then it watches the page's size for a while).
  assert.deepEqual(
    injections.map((injection) => injection.files?.[0] ?? 'call').slice(0, 7),
    ['snapshot.js', 'call', 'call', 'text.js', 'call', 'snapshot.js', 'call'],
  );
  assert.deepEqual(structuredClone(injections[0].target), { tabId: 100, documentIds: ['doc-100-0', 'doc-100-8'] });
  assert.deepEqual(structuredClone(injections[6].target), { tabId: 100, documentIds: ['doc-100-8'] }, 'a ref in a child frame is handled in that frame');
  for (const injection of injections) {
    assert.equal(injection.world, undefined, "scripts must not run in the page's own world");
    assert.equal(injection.target.allFrames, undefined, 'scripts go to named documents, never to "all frames"');
  }

  // The tab ends up somewhere that is not a web page.
  injections.length = 0;
  for (const url of ['chrome://settings/', 'file:///etc/hosts', `chrome-extension://${EXTENSION_ID}/confirm.html`, 'about:blank']) {
    tabs.get(100)!.url = url;
    for (const tool of ['page_snapshot', 'page_text', 'page_scroll']) await refusal('session-a', tool, { tab: 100, to: 'down' });
  }
  assert.deepEqual(injections, []);
});

test('tab_navigate goes only to http(s) URLs', async () => {
  const { navigations, onUpdated, withRules, result, refusal } = loadExtension();
  withRules(OPEN);
  await result('session-a', 'tab_open', { url: 'https://a.example/' });

  assert.equal((await result('session-a', 'tab_navigate', { tab: 100, url: 'https://b.example/' })).url, 'https://b.example/');
  assert.equal((await result('session-a', 'tab_navigate', { tab: 100, to: 'back' })).url, 'https://a.example/');
  assert.equal(await refusal('session-a', 'tab_navigate', { tab: 100, to: 'forward' }), "There is no page to go forward to in this tab's history.");
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'b.example']) await refusal('session-a', 'tab_navigate', { tab: 100, url });
  await refusal('session-a', 'tab_navigate', { tab: 100 });

  // Following a link: its address is read from the page and checked like any other.
  assert.equal((await result('session-a', 'tab_navigate', { tab: 100, ref: 'e1' })).url, 'https://c.example/next');
  for (const ref of ['e2', 'e3', 'nonsense']) await refusal('session-a', 'tab_navigate', { tab: 100, ref });
  assert.deepEqual(navigations, ['https://b.example/', 'history -1', 'history 1', 'https://c.example/next']);
  assert.equal(onUpdated.count(), 0, 'no listener is left behind');

  assert.deepEqual(await result('session-a', 'tab_close', { tab: 100 }), { id: 100 });
  assert.deepEqual(await result('session-a', 'tabs_list'), []);
});

// ---- Site rules ------------------------------------------------------------------------------------

test('a blocked site cannot be opened, navigated to, or reached through a link, and nobody is asked', async () => {
  const { tabs, windows, links, navigations, withRules, result, refusal } = loadExtension();
  withRules({ 'a.example': 'read', 'bank.example': 'block', '*.bank.example': 'block' }, 'read');
  links.set(5, 'https://www.bank.example/transfer');

  assert.match(await refusal('session-a', 'tab_open', { url: 'https://bank.example/' }), /Blocked by the user's rules: bank\.example/);
  await refusal('session-a', 'tab_open', { url: 'https://BANK.example./login' });
  await refusal('session-a', 'tab_open', { url: 'https://chromewebstore.google.com/' });
  assert.equal(tabs.size, 0, 'no tab was opened');

  await result('session-a', 'tab_open', { url: 'https://a.example/' });
  await refusal('session-a', 'tab_navigate', { tab: 100, url: 'https://www.bank.example/' });
  await refusal('session-a', 'tab_navigate', { tab: 100, ref: 'e5' });
  assert.deepEqual(navigations, []);
  assert.equal(windows.size, 0, 'a blocked site is refused without asking');
});

test('a site the user has not decided about is asked about once, and the answer is kept', async () => {
  const { tabs, windows, local, withRules, startTool, result, refusal, question, answer, closeWindow, saved, events } = loadExtension();
  withRules({});

  // Closing the window refuses this request and decides nothing.
  let call = startTool('session-a', 'tab_open', { url: 'https://new.example/page?q=1' });
  assert.deepEqual((await question()).prompt, { kind: 'site', host: 'new.example', url: 'https://new.example/page?q=1' });
  assert.equal(tabs.size, 0, 'nothing opens while the question is open');
  await closeWindow();
  assert.match((await call as { error: string }).error, /did not allow new\.example/);
  assert.deepEqual(saved(), []);
  assert.equal(windows.size, 0);

  // Two calls for the same site share one window. "Read" lets both through and is saved.
  call = startTool('session-a', 'tab_open', { url: 'https://new.example/' });
  const second = startTool('session-b', 'tab_open', { url: 'https://new.example/other' });
  await question();
  await sleep(20);
  assert.equal(windows.size, 1);
  await answer('read');
  assert.equal((await call).ok, true);
  assert.equal((await second).ok, true);
  assert.deepEqual(saved(), [{ site: 'new.example', level: 'read' }]);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'new.example': 'read' } });

  // Decided: no more questions for that site.
  await result('session-a', 'tab_open', { url: 'https://new.example/again' });
  assert.equal(windows.size, 0);

  // "Block" is saved too.
  call = startTool('session-a', 'tab_open', { url: 'https://other.example/' });
  await answer('block');
  assert.match((await call as { error: string }).error, /The user blocked other\.example/);
  assert.match(await refusal('session-a', 'tab_open', { url: 'https://other.example/' }), /Blocked by the user's rules/);
  assert.deepEqual(saved().at(-1), { site: 'other.example', level: 'block' });
  assert.equal(windows.size, 0);
  assert.deepEqual(events().map((event) => `${event.site}: ${event.answer}`), ['new.example: no answer', 'new.example: read', 'other.example: block']);
});

test('only the confirmation window itself can answer a question', async () => {
  const { tabs, onMessage, withRules, startTool, question, saved } = loadExtension();
  withRules({});
  const call = startTool('session-a', 'tab_open', { url: 'https://new.example/' });
  const { id } = await question();
  const page = `chrome-extension://${EXTENSION_ID}/confirm.html#${id}`;

  const forged: [unknown, { id?: string; url?: string }][] = [
    [{ id, type: 'answer', answer: 'write' }, { id: EXTENSION_ID, url: 'https://new.example/' }], // a content script inside a web page
    [{ id, type: 'answer', answer: 'write' }, { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/confirm.html.evil.example/` }],
    [{ id, type: 'answer', answer: 'write' }, { id: 'ffffffffffffffffffffffffffffffff', url: page }], // another extension
    [{ id, type: 'answer', answer: 'write' }, { id: EXTENSION_ID }],
    [{ id: 'wrong-id', type: 'answer', answer: 'write' }, { id: EXTENSION_ID, url: page }],
    [{ id, type: 'answer', answer: 'auto' }, { id: EXTENSION_ID, url: page }], // not one of the buttons
    [{ id, type: 'answer', answer: 'approve' }, { id: EXTENSION_ID, url: page }], // a button of the other kind of question
    [null, { id: EXTENSION_ID, url: page }],
  ];
  for (const [message, sender] of forged) onMessage.fire(message, sender, () => {});
  await sleep(30);
  assert.equal(tabs.size, 0, 'the question is still open and nothing was opened');
  assert.deepEqual(saved(), []);

  onMessage.fire({ id, type: 'answer', answer: 'read' }, { id: EXTENSION_ID, url: page }, () => {});
  assert.equal((await call).ok, true);
});

test('a change to rules.json that gives more permission waits for approval; one that takes away applies at once', async () => {
  const { windows, local, pushRules, startTool, result, refusal, question, answer, events } = loadExtension();
  pushRules({ default: 'ask', sites: { 'blog.example': 'read' } }, 'v1');

  // The agent edited the file. Its next call waits behind the approval window.
  const call = startTool('session-a', 'tab_open', { url: 'https://blog.example/' });
  assert.deepEqual((await question()).prompt, { kind: 'rules', changes: [{ site: 'blog.example', from: 'ask', to: 'read' }] });
  await sleep(20);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'blog.example': 'ask' } }, 'not in force yet');
  await answer('approve');
  assert.equal((await call).ok, true);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'blog.example': 'read' } });

  // Taking permission away needs no approval.
  pushRules({ default: 'ask', sites: { 'blog.example': 'block' } }, 'v2');
  assert.match(await refusal('session-a', 'page_snapshot', { tab: 100 }), /Blocked by the user's rules: blog\.example/);
  assert.equal(windows.size, 0);

  // Putting it back is a raise again, because what counts is what is in force now.
  pushRules({ default: 'ask', sites: { 'blog.example': 'read' } }, 'v3');
  const again = startTool('session-a', 'page_snapshot', { tab: 100 });
  assert.deepEqual((await question()).prompt.changes, [{ site: 'blog.example', from: 'block', to: 'read' }]);
  await answer('reject');
  assert.match((await again as { error: string }).error, /Blocked by the user's rules/);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'blog.example': 'block' } });

  // A rejected version of the file is not asked about again...
  pushRules({ default: 'ask', sites: { 'blog.example': 'read' } }, 'v3');
  await refusal('session-a', 'page_snapshot', { tab: 100 });
  assert.equal(windows.size, 0);
  // ...until the file is saved again.
  pushRules({ default: 'ask', sites: { 'blog.example': 'read' } }, 'v4');
  const third = startTool('session-a', 'page_snapshot', { tab: 100 });
  await answer('approve');
  assert.equal((await third).ok, true);

  assert.deepEqual(events().map((event) => event.event), ['rules-raise', 'rules-lowered', 'rules-raise', 'rules-raise']);
  assert.equal((await result('session-a', 'status')).rules, 'ok');
});

test('a change that mixes raising and lowering: the lowering holds even if the raise is rejected, and across a worker restart', async () => {
  const local: Record<string, unknown> = { inForce: { default: 'ask', sites: { 'a.example': 'write', 'b.example': 'read' } } };
  let extension = loadExtension(local);
  extension.pushRules({ sites: { 'a.example': 'read', 'b.example': 'auto', '*.c.example': 'write' }, default: 'read' }, 'mixed');
  const { prompt } = await extension.question();
  assert.deepEqual(prompt.changes, [
    { site: 'default', from: 'ask', to: 'read' },
    { site: 'b.example', from: 'read', to: 'auto' },
    { site: '*.c.example', from: 'ask', to: 'write' },
  ]);
  await extension.answer('reject');
  await sleep(20);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'a.example': 'read', 'b.example': 'read', '*.c.example': 'ask' } });

  // The worker restarts (Chrome does this at will) and the host sends the same file again.
  extension = loadExtension(local);
  extension.pushRules({ sites: { 'a.example': 'read', 'b.example': 'auto', '*.c.example': 'write' }, default: 'read' }, 'mixed');
  assert.equal((await extension.result('session-a', 'tab_open', { url: 'https://a.example/' })).url, 'https://a.example/');
  assert.equal(extension.windows.size, 0, 'the rejected change is not asked about again');
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'a.example': 'read', 'b.example': 'read', '*.c.example': 'ask' } });

  // Restoring a.example to write is a raise from what is in force.
  extension.pushRules({ sites: { 'a.example': 'write', 'b.example': 'read' } }, 'restore');
  assert.deepEqual((await extension.question()).prompt.changes, [{ site: 'a.example', from: 'read', to: 'write' }]);
  await extension.answer('approve');
  await sleep(20);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'a.example': 'write', 'b.example': 'read' } });
});

test('an invalid rules file changes nothing, and a missing one allows nothing', async () => {
  const local: Record<string, unknown> = { inForce: { default: 'ask', sites: { 'a.example': 'read', 'bank.example': 'block' } } };
  const { pushRules, result, refusal, question, answer } = loadExtension(local);

  for (const text of ['{ not json', '{"default":"auto"}', '{"sites":{"https://a.example":"write"}}', '']) {
    pushRules(text);
    assert.match((await result('session-a', 'status')).rules, /not valid and is being ignored/);
    assert.equal((await result('session-a', 'tab_open', { url: 'https://a.example/' })).url, 'https://a.example/');
    await refusal('session-a', 'tab_open', { url: 'https://bank.example/' });
  }
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'a.example': 'read', 'bank.example': 'block' } });

  pushRules(null); // rules.json was deleted
  // Losing a block line is a raise like any other: the block stays until the user says otherwise.
  assert.deepEqual((await question()).prompt.changes, [{ site: 'bank.example', from: 'block', to: 'ask' }]);
  assert.deepEqual(local.inForce, { default: 'ask', sites: { 'a.example': 'ask', 'bank.example': 'block' } }, 'allowances are gone at once, blocks stay');
  await answer('reject');
  await refusal('session-a', 'tab_open', { url: 'https://bank.example/' });
});

test('a tab that ends up on a site that is not allowed gives away nothing about it', async () => {
  const { redirects, windows, tabs, injections, withRules, startTool, result, refusal, question, closeWindow } = loadExtension();
  withRules({ 'a.example': 'read', 'bank.example': 'block' });
  redirects.set('https://a.example/go', 'https://bank.example/account');
  redirects.set('https://a.example/out', 'https://unknown.example/landing');

  // A redirect to a blocked site: the tab is there, but its title is not reported and it cannot be read.
  const hidden = { id: 100, title: '', url: 'https://bank.example/account', hidden: "bank.example is blocked by the user's rules" };
  assert.deepEqual(await result('session-a', 'tab_open', { url: 'https://a.example/go' }), hidden);
  assert.deepEqual(await result('session-a', 'tabs_list'), [hidden]);
  for (const tool of ['page_snapshot', 'page_text', 'page_scroll']) assert.match(await refusal('session-a', tool, { tab: 100, to: 'down' }), /Blocked by the user's rules/);
  await refusal('session-a', 'tab_navigate', { tab: 100, to: 'back' });
  await refusal('session-a', 'tab_navigate', { tab: 100, ref: 'e1' });
  assert.deepEqual(injections, []);
  assert.equal(windows.size, 0);

  // A redirect to a site the user has not decided about: they are asked, and "no" hides it the same way.
  const call = startTool('session-a', 'tab_navigate', { tab: 100, url: 'https://a.example/out' });
  assert.equal((await question()).prompt.host, 'unknown.example');
  await closeWindow();
  assert.deepEqual((await call as { result: unknown }).result, { id: 100, title: '', url: 'https://unknown.example/landing', hidden: 'unknown.example has not been allowed by the user' });

  // The user's own navigation can also take a tab somewhere else; the next read is judged by where it is now.
  tabs.get(100)!.url = 'https://a.example/';
  assert.equal((await result('session-a', 'page_snapshot', { tab: 100 })).url, 'https://a.example/');
});

test('frames from sites that are not allowed are left out, with everything inside them, and nobody is asked', async () => {
  const { frames, injections, windows, withRules, result } = loadExtension();
  withRules({ 'a.example': 'read', 'ok.example': 'read', 'bank.example': 'block' });
  await result('session-a', 'tab_open', { url: 'https://a.example/' });
  frames.set(100, [
    { frameId: 1, parentFrameId: 0, url: 'https://ok.example/widget' },
    { frameId: 2, parentFrameId: 0, url: 'https://bank.example/balance' },
    { frameId: 3, parentFrameId: 2, url: 'https://ok.example/inside-bank' },
    { frameId: 4, parentFrameId: 0, url: 'https://undecided.example/ad' },
    { frameId: 5, parentFrameId: 0, url: 'about:blank' },
    { frameId: 6, parentFrameId: 2, url: 'about:srcdoc' },
    { frameId: 7, parentFrameId: 0, url: `chrome-extension://ffffffffffffffffffffffffffffffff/panel.html` },
    // Chrome listed this frame on an allowed site, but by the time it is read it has moved on.
    { frameId: 8, parentFrameId: 0, url: 'https://ok.example/moved', reports: 'https://bank.example/secret' },
  ]);

  const snapshot = await result('session-a', 'page_snapshot', { tab: 100, all: true });
  assert.deepEqual(structuredClone(injections[0].target.documentIds), ['doc-100-0', 'doc-100-1', 'doc-100-5', 'doc-100-8']);
  assert.deepEqual(snapshot.lines.map((line: { text: string }) => line.text).filter((text: string) => text.startsWith('button')), [
    'button "in https://a.example/"',
    'button "in https://ok.example/widget"',
    'button "in about:blank"',
  ]);
  assert.deepEqual(snapshot.skipped, ['bank.example', 'undecided.example']);
  assert.doesNotMatch(JSON.stringify(snapshot), /balance|inside-bank|secret|moved/);

  const text = await result('session-a', 'page_text', { tab: 100 });
  assert.deepEqual(text.skipped, ['bank.example', 'undecided.example']);
  assert.doesNotMatch(JSON.stringify(text), /balance|inside-bank|secret|moved/);
  assert.equal(windows.size, 0, 'embedded sites do not open questions');
});

test('a page whose frames change under the reader is read on the second try', async () => {
  const { chrome, injections, withRules, result } = loadExtension();
  withRules({ 'a.example': 'read' });
  await result('session-a', 'tab_open', { url: 'https://a.example/' });

  // The first script sent fails, as it does when a targeted document has just been replaced.
  const inject = chrome.scripting.executeScript;
  let failures = 1;
  chrome.scripting.executeScript = async (injection: any) => {
    if (failures-- > 0) throw new Error('No document with id doc-100-9 in tab with id 100');
    return inject(injection);
  };
  assert.equal((await result('session-a', 'page_snapshot', { tab: 100 })).url, 'https://a.example/');
  assert.equal(injections.length, 3);
});


test('each call is logged with the site it acted on, if the tab is the caller\'s', async () => {
  const { tabs, sent, withRules, result, refusal } = loadExtension();
  withRules({ 'shop.example': 'read', 'mail.example': 'read' });
  tabs.set(7, { id: 7, url: 'https://mail.example/inbox', title: 'Inbox', active: true, status: 'complete' }); // the user's own tab
  const site = () => sent.filter((message) => typeof message.id === 'number').at(-1).site;

  await result('session-a', 'tab_open', { url: 'https://shop.example/' });
  assert.equal(site(), undefined, 'tab_open has its URL in the log already');
  await result('session-a', 'page_snapshot', { tab: 100 });
  assert.equal(site(), 'shop.example');
  await refusal('session-a', 'page_click', { tab: 100, ref: 'e1' });
  assert.equal(site(), 'shop.example', 'a refused call is logged with its site too');
  await refusal('session-a', 'page_snapshot', { tab: 7 });
  assert.equal(site(), undefined, 'nothing is written down about a tab that is not the caller\'s');
  await refusal('session-b', 'page_snapshot', { tab: 100 });
  assert.equal(site(), undefined);
});

test('the activity page is told what is going on, and only the activity page', async () => {
  const { onMessage, session, withRules } = loadExtension();
  withRules({ 'shop.example': 'write', 'bank.example': 'block' });
  session.writeUntil = { 'shop.example': Date.now() + 300_000, 'old.example': Date.now() - 1 };
  const page = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/panel.html` };
  const ask = (message: unknown, sender: object) => new Promise<unknown>((resolve) => {
    onMessage.fire(message, sender, resolve);
    setTimeout(() => resolve('no answer'), 100);
  });

  const state = structuredClone(await ask({ panel: 'load' }, page)) as any;
  assert.equal(state.connected, true);
  assert.equal(state.rulesStatus, 'ok');
  assert.deepEqual(state.rules, { default: 'ask', sites: { 'shop.example': 'write', 'bank.example': 'block' } });
  assert.deepEqual(Object.keys(state.writeUntil), ['shop.example'], 'only allowances that have not run out');
  assert.equal(state.log.entries[0].tool, 'tab_open');

  // A content script inside a web page, another extension, and a look-alike address get nothing.
  for (const sender of [
    { id: EXTENSION_ID, url: 'https://shop.example/' },
    { id: 'ffffffffffffffffffffffffffffffff', url: page.url },
    { id: EXTENSION_ID, url: `${page.url}.evil.example/` },
    { id: EXTENSION_ID },
  ]) {
    assert.equal(await ask({ panel: 'load' }, sender), 'no answer');
    assert.equal(await ask({ panel: 'stop' }, sender), 'no answer');
  }
  assert.deepEqual(Object.keys(session.writeUntil as object), ['shop.example', 'old.example'], 'and could not withdraw anything either');

  // "Withdraw all": everything allowed "for 15 minutes" is withdrawn.
  assert.equal(await ask({ panel: 'stop' }, page), true);
  assert.deepEqual(session.writeUntil, {});
  assert.equal((structuredClone(await ask({ panel: 'load' }, page)) as any).stopped, true);
});

test('the activity page lists what goes without a question, and can only take it away', async () => {
  const local: Record<string, unknown> = { uploadFolders: [{ site: 'shop.example', folder: '/Users/me/cards' }] };
  const { onMessage, session, withRules, saved } = loadExtension(local);
  withRules({ 'shop.example': 'auto', 'blog.example': 'write' });
  session.uploadUntil = { 'upload\nblog.example\n/Users/me/out': Date.now() + 300_000, 'upload\nold.example\n/tmp': Date.now() - 1 };
  const page = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/panel.html` };
  const ask = (message: unknown, sender: object) => new Promise<unknown>((resolve) => {
    onMessage.fire(message, sender, resolve);
    setTimeout(() => resolve('no answer'), 100);
  });
  const state = structuredClone(await ask({ panel: 'load' }, page)) as any;
  assert.deepEqual(state.uploadFolders, [{ site: 'shop.example', folder: '/Users/me/cards' }]);
  assert.deepEqual(state.uploadUntil.map((entry: any) => [entry.site, entry.folder]), [['blog.example', '/Users/me/out']]);
  assert.equal(state.stopped, false);

  // A page cannot change a site's level; the activity page can only lower "without asking" to "ask first".
  assert.equal(await ask({ panel: 'ask-first', site: 'shop.example' }, { id: EXTENSION_ID, url: 'https://shop.example/' }), 'no answer');
  assert.equal((local.inForce as any).sites['shop.example'], 'auto');
  assert.equal(await ask({ panel: 'ask-first', site: 'blog.example' }, page), true);
  assert.equal(await ask({ panel: 'ask-first', site: 'new.example' }, page), true);
  assert.deepEqual((local.inForce as any).sites, { 'shop.example': 'auto', 'blog.example': 'write' }, 'a site that is not at that level is left alone: nothing is raised or added');
  assert.equal(await ask({ panel: 'ask-first', site: 'shop.example' }, page), true);
  assert.equal((local.inForce as any).sites['shop.example'], 'write');
  assert.deepEqual(saved(), [{ site: 'shop.example', level: 'write' }]);
});

test('the profile has a name, which only the activity page can change, and the host hears it first', async () => {
  const local: Record<string, unknown> = {};
  const { sent, onMessage, withRules, result } = loadExtension(local);
  await until(() => sent.length > 0, 'the first message to the host');
  const made = sent[0].profile as string;
  assert.match(made, /^profile-[0-9a-f]{4}$/, 'a made-up name until the user gives one, and it is the first thing sent');
  assert.equal(local.profile, made, 'kept, so it is the same after a restart');
  withRules({});
  assert.equal(((await result('s', 'status')) as { profile: string }).profile, made);

  const ask = (message: unknown, sender: unknown) => new Promise((resolve) => (onMessage.fire(message, sender, resolve), setTimeout(() => resolve('ignored'), 100)));
  const panel = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/panel.html` };
  // A web page's content script, or another extension, cannot rename it.
  assert.equal(await ask({ panel: 'rename', name: 'work' }, { id: EXTENSION_ID, url: 'https://evil.example/' }), 'ignored');
  assert.equal(await ask({ panel: 'rename', name: 'work' }, { id: 'someoneelse', url: panel.url }), 'ignored');
  // A name that could not be part of a file name is refused.
  for (const bad of ['../x', 'Work', 'a b', '', 'x'.repeat(33), 42]) assert.match(String(await ask({ panel: 'rename', name: bad }, panel)), /A name is 1 to 32 characters/);
  assert.equal(local.profile, made);
  assert.equal(await ask({ panel: 'rename', name: 'work' }, panel), null);
  assert.equal(local.profile, 'work');
  assert.deepEqual(sent.at(-1), { profile: 'work' }, 'the host is told, since the name can select another rules file');
  assert.equal(((await result('s', 'status')) as { profile: string }).profile, 'work');

  // After a restart the stored name is used.
  const again = loadExtension(local);
  await until(() => again.sent.length > 0, 'the first message to the host');
  assert.deepEqual(again.sent[0], { profile: 'work' });
});

test('a second profile does not inherit what the first was allowed: the shared rules file has to be approved there too', async () => {
  const shared = '{"default":"ask","sites":{"shop.example":"write","news.example":"read","bank.example":"block"}}';
  // The first profile approved this file long ago.
  const first = loadExtension({ inForce: JSON.parse(shared) });
  first.pushRules(shared, 'v1');
  first.tabs.set(1, { id: 1, url: 'about:blank', title: '', active: false, status: 'complete' });
  assert.equal(((await first.result('s', 'tab_open', { url: 'https://news.example/' })) as { url: string }).url, 'https://news.example/');

  // A profile that has never seen it gets the same file from the host.
  const second = loadExtension();
  second.pushRules(shared, 'v1');
  const { prompt } = await second.question();
  assert.equal(prompt.kind, 'rules');
  assert.deepEqual((prompt as { changes: { site: string; to: string }[] }).changes.map(({ site, to }) => `${site} → ${to}`).sort(), ['news.example → read', 'shop.example → write']);
  // Until the user approves it in this profile, only what the file takes away is in force.
  assert.deepEqual(second.local.inForce, { default: 'ask', sites: { 'shop.example': 'ask', 'news.example': 'ask', 'bank.example': 'block' } });
  await second.answer('reject');
  await until(() => second.events().some((event: any) => event.event === 'rules-raise'), 'the answer to be recorded');
  assert.deepEqual(second.local.inForce, { default: 'ask', sites: { 'shop.example': 'ask', 'news.example': 'ask', 'bank.example': 'block' } });
  assert.match(await second.refusal('s', 'tab_open', { url: 'https://bank.example/' }), /block/i);
});
