import assert from 'node:assert/strict';
import test from 'node:test';
import { trustedOrigin } from '../src/trusted-origin.js';

const origin = 'https://mac.tailnet.ts.net';

test('trustedOrigin accepts exact https origins', () => {
  for (const value of [origin, origin + ':8443', 'https://studio.example.test'])
    assert.equal(trustedOrigin(value), value);
});

test('trustedOrigin rejects non-canonical or unsafe values', () => {
  for (const value of [
    undefined, '', 'http://mac.tailnet.ts.net', origin + '/', origin + '/app',
    origin + '?x=1', origin + '#x', 'https://u:p@mac.tailnet.ts.net',
    'https://Mac.Tailnet.ts.net', origin + ':443', ' ' + origin, origin + ' ',
    'mac.tailnet.ts.net', 'javascript:alert(1)', 'file:///x',
  ]) assert.equal(trustedOrigin(value), '', String(value));
});
