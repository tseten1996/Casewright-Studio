import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { makeServer } from '../src/server.js';

test('connections are local, read-only and make no outbound requests', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  const server = makeServer(':memory:').listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/api/dashboard/connections';
  async function read(headers = {}, method = 'GET') {
    const req = request(url, { headers, method });
    req.end();
    const [res] = await once(req, 'response');
    let body = '';
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode, body };
  }
  const response = await read();
  assert.equal(response.status, 200);
  const data = JSON.parse(response.body);
  assert.deepEqual(Object.keys(data), ['connections']);
  assert.equal(data.connections.length, 10);
  assert.equal(data.connections.find(row => row.id === 'storage').reason, 'in-memory');
  assert.equal((await read({}, 'POST')).status, 405);
  assert.equal((await read({ Host: 'foreign.test' })).status, 403);
  assert.equal((await read({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(outbound.mock.callCount(), 0);
});
