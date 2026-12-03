import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostOf, levelFor, meet, NO_RULES, parseRules, raises, sameRules, type Level, type Rules } from '../shared/rules.js';

const rules = (sites: Record<string, Level>, fallback: Level = 'ask'): Rules => {
  const parsed = parseRules(JSON.stringify({ default: fallback, sites }));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.rules;
};
const level = (set: Rules, url: string) => levelFor(set, hostOf(url)!);

test('a host gets its own entry, else the closest wildcard above it, else the default', () => {
  const set = rules({ 'example.com': 'write', '*.example.com': 'read', '*.pay.example.com': 'block', 'a.pay.example.com': 'auto' });
  assert.equal(level(set, 'https://example.com/x'), 'write');
  assert.equal(level(set, 'https://www.example.com/'), 'read');
  assert.equal(level(set, 'https://deep.www.example.com/'), 'read');
  assert.equal(level(set, 'https://x.pay.example.com/'), 'block');
  assert.equal(level(set, 'https://a.pay.example.com/'), 'auto');
  assert.equal(level(set, 'https://pay.example.com/'), 'read', '*.pay.example.com does not cover pay.example.com itself');
  assert.equal(level(set, 'https://other.org/'), 'ask');
  assert.equal(level(set, 'https://notexample.com/'), 'ask', 'a wildcard matches whole labels only');
  assert.equal(level(rules({ '*.example.com': 'read' }), 'https://example.com/'), 'ask', '*.example.com does not cover example.com itself');
});

test('a blocked site stays blocked however its address is spelled', () => {
  const set = rules({ 'example.com': 'block', '*.example.com': 'block', '한글.kr': 'block', '127.0.0.1': 'block' }, 'read');
  for (const url of [
    'https://example.com/',
    'https://EXAMPLE.com/',
    'https://example.com./',
    'https://Example.COM.:8443/path?x=1',
    'http://example.com:8080/',
    'https://user:pw@example.com/',
    'https://www.example.com./',
    'https://한글.kr/',
    'https://xn--bj0bj06e.kr/',
    'http://127.0.0.1:3000/',
    'http://127.1/',
    'http://2130706433/',
    'http://0x7f.0.0.1/',
  ]) {
    assert.equal(level(set, url), 'block', url);
  }
  assert.equal(level(rules({ 'XN--BJ0BJ06E.kr': 'block', 'Example.COM.': 'block' }, 'read'), 'https://한글.kr/'), 'block', 'keys are normalized like hosts');
  assert.equal(level(rules({ 'XN--BJ0BJ06E.kr': 'block', 'Example.COM.': 'block' }, 'read'), 'https://example.com/'), 'block');
});

test('only http(s) URLs have a host to look up', () => {
  for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'chrome://settings', 'about:blank', 'data:text/html,x', 'example.com', '', undefined, 7]) {
    assert.equal(hostOf(url), undefined, String(url));
  }
});

test('a rules file with anything unexpected in it is rejected whole', () => {
  const bad = [
    'not json',
    '[]',
    '"read"',
    '{"default":"write","sites":{}}',
    '{"default":"auto","sites":{}}',
    '{"default":"everything","sites":{}}',
    '{"sites":[]}',
    '{"sites":{"example.com":"readwrite"}}',
    '{"sites":{"example.com":true}}',
    '{"sites":{"https://example.com":"read"}}',
    '{"sites":{"example.com/path":"read"}}',
    '{"sites":{"example.com:8080":"read"}}',
    '{"sites":{"*":"read"}}',
    '{"sites":{"*.":"read"}}',
    '{"sites":{"exa*mple.com":"read"}}',
    '{"sites":{"":"read"}}',
    '{"sites":{"a b.com":"read"}}',
    '{"site":{"example.com":"read"}}',
    '{"default":"ask","sites":{},"extra":1}',
  ];
  for (const text of bad) assert.equal(parseRules(text).ok, false, text);

  assert.deepEqual(parseRules('{}'), { ok: true, rules: NO_RULES });
  assert.deepEqual(parseRules('{"default":"read","sites":{"Example.com":"write","*.Example.COM.":"auto"}}'), {
    ok: true,
    rules: { default: 'read', sites: { 'example.com': 'write', '*.example.com': 'auto' } },
  });
  assert.deepEqual(parseRules('{"sites":{"example.com":"auto","EXAMPLE.COM":"read"}}'), { ok: true, rules: { default: 'ask', sites: { 'example.com': 'read' } } }, 'two spellings of one site: the lower wins');
});

test('every way of giving more permission counts as a raise', () => {
  const base = rules({ 'cafe.portal.example': 'read', '*.bank.example': 'block', 'shop.example': 'write' });
  const raised = (next: Rules) => raises(base, next).map(({ site, from, to }) => `${site}: ${from} → ${to}`);

  assert.deepEqual(raised(base), []);
  assert.deepEqual(raised(rules({ ...base.sites, 'new.example': 'read' })), ['new.example: ask → read'], 'allowing a new site');
  assert.deepEqual(raised(rules({ ...base.sites, 'cafe.portal.example': 'write' })), ['cafe.portal.example: read → write'], 'raising a level');
  assert.deepEqual(raised(rules({ ...base.sites, 'shop.example': 'auto' })), ['shop.example: write → auto'], 'adding auto');
  assert.deepEqual(raised(rules(base.sites, 'read')), ['default: ask → read'], 'raising the default');
  assert.deepEqual(raised(rules({ ...base.sites, '*.portal.example': 'read' })), ['*.portal.example: ask → read'], 'widening a site to its whole domain');
  assert.deepEqual(raised(rules({ 'cafe.portal.example': 'read', 'shop.example': 'write' })), ['*.bank.example: block → ask'], 'deleting a block line');
  assert.deepEqual(raised(rules({ 'cafe.portal.example': 'read', '*.bank.example': 'block' }, 'read')), ['default: ask → read'], 'deleting a line under a higher default is a lowering here');
  assert.deepEqual(raises(rules({ 'x.example': 'read', '*.example': 'write' }), rules({ '*.example': 'write' })).map((r) => r.site), ['x.example'], 'deleting a lower line so a higher one applies');

  // Lowering is never a raise.
  assert.deepEqual(raised(rules({ 'cafe.portal.example': 'block', '*.bank.example': 'block', 'shop.example': 'read' }, 'block')), []);
  assert.deepEqual(raised(rules({ ...base.sites, 'unknown.example': 'block' })), []);
});

test('an entry written to catch the comparison\'s test host does not hide a raise', () => {
  const before = rules({});
  // *.portal.example is opened for writing, while entries named like the probe host pretend nothing changed.
  const sneaky = rules({ '*.portal.example': 'write', 'probe.portal.example': 'block', 'probe0.portal.example': 'block', 'probe': 'block', 'probe1': 'block' });
  assert.deepEqual(raises(before, sneaky).map(({ site, to }) => `${site} → ${to}`), ['*.portal.example → write']);
  assert.equal(levelFor(meet(before, sneaky), 'cafe.portal.example'), 'ask', 'and it is not in force until approved');
});

test('meet gives every host the lower of its two levels', () => {
  const a = rules({ 'example.com': 'write', '*.example.com': 'read', 'x.org': 'block' }, 'read');
  const b = rules({ 'example.com': 'read', 'www.example.com': 'auto', '*.x.org': 'write', 'y.net': 'auto' }, 'ask');
  const both = meet(a, b);
  const order = ['block', 'ask', 'read', 'write', 'auto'];
  for (const host of ['example.com', 'www.example.com', 'a.example.com', 'a.b.example.com', 'x.org', 'a.x.org', 'y.net', 'a.y.net', 'other.dev', 'localhost']) {
    const expected = order[Math.min(order.indexOf(levelFor(a, host)), order.indexOf(levelFor(b, host)))];
    assert.equal(levelFor(both, host), expected, host);
  }
  assert.deepEqual(raises(a, both), []);
  assert.deepEqual(raises(b, both), []);
  assert.ok(sameRules(meet(a, a), a));
});

test('lowering then raising again needs approval again', () => {
  // What is in force is the reference, not what was once approved.
  let inForce = rules({ 'blog.example': 'write' });

  const lowered = rules({ 'blog.example': 'block' });
  assert.deepEqual(raises(inForce, lowered), []);
  inForce = meet(inForce, lowered);
  assert.equal(levelFor(inForce, 'blog.example'), 'block');

  const restored = rules({ 'blog.example': 'write' });
  assert.deepEqual(raises(inForce, restored), [{ site: 'blog.example', from: 'block', to: 'write' }]);
  inForce = meet(inForce, restored); // while the approval is pending, or after it is refused
  assert.equal(levelFor(inForce, 'blog.example'), 'block');

  // A change that mixes a lowering with a raise: the lowering holds whether or not the raise is approved.
  inForce = rules({ 'a.example': 'write', 'b.example': 'read' });
  const mixed = rules({ 'a.example': 'read', 'b.example': 'auto' });
  inForce = meet(inForce, mixed);
  assert.deepEqual(inForce.sites, { 'a.example': 'read', 'b.example': 'read' });
  assert.deepEqual(raises(inForce, rules({ 'a.example': 'write', 'b.example': 'read' })), [{ site: 'a.example', from: 'read', to: 'write' }]);
});
