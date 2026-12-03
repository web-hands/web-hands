import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUrl } from '../shared/url.js';

test('http and https URLs are allowed', () => {
  assert.deepEqual(checkUrl('https://example.com/a?b=1'), { ok: true, url: 'https://example.com/a?b=1' });
  assert.equal(checkUrl('http://localhost:3000').ok, true);
  assert.equal(checkUrl('HTTPS://EXAMPLE.COM').ok, true);
});

test('every other kind of URL is refused', () => {
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'chrome://settings',
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html',
    'view-source:https://example.com',
    'about:blank',
    'blob:https://example.com/1234',
    'ftp://example.com',
    'example.com',
    '',
    undefined,
    42,
  ]) {
    assert.equal(checkUrl(url).ok, false, `${String(url)} must be refused`);
  }
});
