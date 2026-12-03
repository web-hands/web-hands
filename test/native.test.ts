import assert from 'node:assert/strict';
import { test } from 'node:test';
import { frame, unframer } from '../shared/native.js';

test('native messages survive being split and joined at any byte', () => {
  const messages = [{ id: 1, text: '한글과 emoji 🙂' }, { id: 2 }, { id: 3, list: [1, 2, 3] }];
  const bytes = Buffer.concat(messages.map(frame));
  for (const size of [1, 2, 3, 5, 7, bytes.length]) {
    const received: unknown[] = [];
    const feed = unframer((message) => received.push(message));
    for (let i = 0; i < bytes.length; i += size) feed(bytes.subarray(i, i + size));
    assert.deepEqual(received, messages, `chunk size ${size}`);
  }
});
